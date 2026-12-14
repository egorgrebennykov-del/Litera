import test from "node:test";
import assert from "node:assert/strict";
import {
  enrichBookDescription,
  extractAstAnnotationFromHtml,
  hasRealDescription,
} from "../server/bookDescriptionService.js";

test("hasRealDescription detects missing, short, URL, and boilerplate descriptions", () => {
  assert.equal(hasRealDescription({ info: {} }), false);
  assert.equal(hasRealDescription({ info: { description: "Коротко" } }), false);
  assert.equal(
    hasRealDescription({ info: { description: "https://news.xlm.ru/comics/206/long-url-slug" } }),
    false,
  );
  assert.equal(
    hasRealDescription({
      info: {
        description:
          "Книга «Афганистан» авторства Соколов Б.В. Издание доступно к заказу в каталоге Litera с быстрой доставкой и гарантией качества.",
      },
    }),
    false,
  );
  assert.equal(
    hasRealDescription({
      info: {
        description:
          "История Афганистана — это почти непрерывная история войн с короткими мирными передышками.",
      },
    }),
    true,
  );
});

test("extractAstAnnotationFromHtml parses AST annotation block cleanly", () => {
  const html = `
    <html><body>
      <section>
        <h2 class="h h--2 drop-list__title">Аннотация</h2>
        <div class="drop-list__content">
          <div class="text">
            <p>История Афганистана &ndash; это почти непрерывная история войн.<br/>В этой горной стране побывали многие завоеватели.</p>
          </div>
        </div>
      </section>
    </body></html>
  `;
  const extracted = extractAstAnnotationFromHtml(html);
  assert.match(extracted, /История Афганистана – это почти непрерывная история войн\./);
  assert.match(extracted, /\nВ этой горной стране побывали многие завоеватели\./);
  assert.ok(!extracted.includes("<p>"));
});

test("enrichBookDescription uses ast.ru first, falls back to Gemini, persists via GraphQL, and deduplicates", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const mutations = [];
  let astFetchCount = 0;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://ast.ru/search/")) {
      astFetchCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        ok: true,
        status: 200,
        url: "https://ast.ru/book/afganistan-889818/",
        async text() {
          return `<h2 class="h h--2 drop-list__title">Аннотация</h2><div class="text"><p>Подлинная издательская аннотация книги о многовековой истории Афганистана.</p></div>`;
        },
      };
    }
    if (u.includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: "Увлекательное исследование ключевых этапов истории и культуры, основанное на архивных материалах.\n\nИздание адресовано широкому кругу читателей, интересующихся историческими событиями.",
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (u.includes("hasura")) {
      const body = JSON.parse(init?.body || "{}");
      mutations.push(body);
      return new Response(
        JSON.stringify({ data: { update_books_by_pk: { id: body?.variables?.id } } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("Not found", { status: 404 });
  };

  const env = {
    NHOST_GRAPHQL_URL: "https://mock.hasura.nhost.run/v1/graphql",
    NHOST_ADMIN_SECRET: "mock-secret",
    GEMINI_API_KEY: "mock-gemini",
  };

  const astBook = {
    id: 6614,
    name: "Афганистан. Полная история страны",
    publisher: "Издательство АСТ",
    info: { code: "ASE000000000889818", author: "Соколов Б.В." },
  };

  // Concurrent calls deduplicate AST fetch and persist once
  const [res1, res2] = await Promise.all([
    enrichBookDescription(astBook, env, { persist: true, awaitPersist: true }),
    enrichBookDescription(astBook, env, { persist: true, awaitPersist: true }),
  ]);

  assert.equal(astFetchCount, 1);
  assert.equal(res1.info.description_source, "ast.ru");
  assert.match(res1.info.description, /Подлинная издательская аннотация/);
  assert.equal(res2.info.description, res1.info.description);
  assert.equal(mutations.length, 1);
  assert.match(mutations[0].query, /\$id: bigint!, \$info: json!/);

  // Already enriched book skips all external requests
  const already = await enrichBookDescription(res1, env, { persist: true });
  assert.equal(astFetchCount, 1);
  assert.equal(already.info.description, res1.info.description);

  // Non-AST book falls back to Gemini
  const nonAstBook = {
    id: 9999,
    name: "История искусств",
    publisher: "Эксмо",
    info: { author: "Иванов И." },
  };
  const gemDisabled = await enrichBookDescription(nonAstBook, {
    ...env,
    DISABLE_EXTERNAL_AI: "true",
  });
  assert.equal(hasRealDescription(gemDisabled), false);

  const gemRes = await enrichBookDescription(nonAstBook, env, {
    persist: true,
    awaitPersist: true,
  });
  assert.equal(gemRes.info.description_source, "gemini");
  assert.match(gemRes.info.description, /Увлекательное исследование/);
  assert.equal(mutations.length, 2);
});
