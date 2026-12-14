import test from "node:test";
import assert from "node:assert/strict";
import worker from "../server/worker.js";

const BASE_HTML = `<!doctype html>
<html lang="ru">
  <head>
    <title>Litera</title>
    <meta name="description" content="Default desc" />
    <link rel="canonical" href="https://litera.egor-grebennykov.workers.dev/" />
    <meta property="og:title" content="Litera" />
    <meta property="og:description" content="Default desc" />
    <meta property="og:url" content="https://litera.egor-grebennykov.workers.dev/" />
    <meta property="og:image" content="https://litera.egor-grebennykov.workers.dev/assets/img/icon-512.png" />
  </head>
  <body>
    <div id="root">
      <main class="litera-ssr-fallback"><h1>Litera</h1></main>
    </div>
  </body>
</html>`;

function createMockEnv() {
  return {
    NHOST_GRAPHQL_URL: "https://mock.hasura.nhost.run/v1/graphql",
    NHOST_ADMIN_SECRET: "mock-secret",
    SESSION_SECRET: "worker-seo-test-secret-0123456789abcdef",
    ASSETS: {
      async fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/index.html" || pathname === "/") {
          return new Response(BASE_HTML, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        if (pathname === "/nhost.html") {
          return new Response("<html><body>Nhost Viewer</body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        if (pathname === "/assets/app.js") {
          return new Response("console.log('ok');", {
            status: 200,
            headers: { "Content-Type": "application/javascript; charset=utf-8" },
          });
        }
        if (pathname === "/assets/does-not-exist.js") {
          // Simulate SPA asset fallback returning index.html
          return new Response(BASE_HTML, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    },
  };
}

test("Worker serves SEO/AI discovery files, security headers, CSP, SSR meta, and real 404s", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init?.body || "{}");
    const q = String(body.query || "");
    if (q.includes("books_by_pk")) {
      const id = body.variables?.id;
      if (id === 35544) {
        return new Response(
          JSON.stringify({
            data: {
              books_by_pk: {
                id: 35544,
                name: "Преступление и наказание",
                price: 14.5,
                publisher: "АСТ",
                image: "https://cdn.example/crime.jpg",
                info: {
                  author: "Ф. М. Достоевский",
                  isbn: "978-5-17-000001-1",
                  description: "Роман Фёдора Михайловича Достоевского.",
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: { books_by_pk: null } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (q.includes("books(")) {
      return new Response(
        JSON.stringify({
          data: {
            books: [
              {
                id: 35544,
                name: "Преступление и наказание",
                price: 14.5,
                publisher: "АСТ",
                image: "https://cdn.example/crime.jpg",
                info: { author: "Ф. М. Достоевский", genre: "Классика" },
                created_at: "2026-01-10T00:00:00Z",
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (q.includes("announcements")) {
      return new Response(JSON.stringify({ data: { announcements: [] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 });
  };

  const env = createMockEnv();
  const ctx = { waitUntil() {} };

  // Discovery endpoints
  const robots = await worker.fetch(new Request("https://litera.local/robots.txt"), env, ctx);
  assert.equal(robots.status, 200);
  const robotsText = await robots.text();
  assert.match(robotsText, /Disallow: \/api\//);
  assert.match(robotsText, /Sitemap:/);

  const sitemap = await worker.fetch(new Request("https://litera.local/sitemap.xml"), env, ctx);
  assert.equal(sitemap.status, 200);
  const sitemapXml = await sitemap.text();
  assert.match(sitemapXml, /<urlset/);
  assert.match(sitemapXml, /\/catalog</);
  assert.match(sitemapXml, /\/book\/35544/);
  assert.doesNotMatch(sitemapXml, /\/(?:discount|new|testimonial)(?:<|\b)/);

  const llms = await worker.fetch(new Request("https://litera.local/llms.txt"), env, ctx);
  assert.equal(llms.status, 200);
  const llmsText = await llms.text();
  assert.match(llmsText, /Litera Bookstore/);
  assert.match(llmsText, /\/catalog\)/);
  assert.doesNotMatch(llmsText, /\/(?:discount|new|testimonial)\b/);

  const llmsFull = await worker.fetch(new Request("https://litera.local/llms-full.txt"), env, ctx);
  assert.equal(llmsFull.status, 200);
  const llmsFullText = await llmsFull.text();
  assert.match(llmsFullText, /Преступление и наказание/);
  assert.match(llmsFullText, /\/catalog\b/);
  assert.doesNotMatch(llmsFullText, /\/(?:discount|new|testimonial)\b/);

  const catalog = await worker.fetch(new Request("https://litera.local/catalog.json"), env, ctx);
  assert.equal(catalog.status, 200);
  const catJson = await catalog.json();
  assert.equal(catJson.items[0].id, 35544);

  // SSR catalog HTML on /catalog
  const catalogPage = await worker.fetch(new Request("https://litera.local/catalog"), env, ctx);
  assert.equal(catalogPage.status, 200);
  const catalogPageHtml = await catalogPage.text();
  assert.match(catalogPageHtml, /<title>Каталог книг — Litera<\/title>/);
  assert.match(catalogPageHtml, /\/book\/35544/);

  // HTML route gets CSP, security headers, and announcements hydration script
  const homeRes = await worker.fetch(new Request("https://litera.local/"), env, ctx);
  assert.equal(homeRes.status, 200);
  assert.ok(homeRes.headers.get("Content-Security-Policy"));
  assert.equal(homeRes.headers.get("X-Frame-Options"), "DENY");
  assert.equal(homeRes.headers.get("X-Content-Type-Options"), "nosniff");
  assert.match(await homeRes.text(), /window\.__LITERA_INITIAL_ANNOUNCEMENTS__/);

  // SSR meta & JSON-LD injection for /book/35544
  const bookRes = await worker.fetch(new Request("https://litera.local/book/35544"), env, ctx);
  assert.equal(bookRes.status, 200);
  const bookHtml = await bookRes.text();
  assert.match(bookHtml, /<title>Преступление и наказание/);
  assert.match(bookHtml, /"@type":"Book"/);
  assert.match(bookHtml, /litera-ssr-fallback/);

  // Missing asset returns real 404 even when asset fetcher returned HTML
  const missingAsset = await worker.fetch(
    new Request("https://litera.local/assets/does-not-exist.js"),
    env,
    ctx,
  );
  assert.equal(missingAsset.status, 404);

  // Unknown & removed SPA routes return 404 + noindex
  for (const removedOrUnknown of ["/no-such-page", "/discount", "/new", "/testimonial"]) {
    const unknownRoute = await worker.fetch(
      new Request(`https://litera.local${removedOrUnknown}`),
      env,
      ctx,
    );
    assert.equal(unknownRoute.status, 404, `${removedOrUnknown} status`);
    assert.equal(
      unknownRoute.headers.get("X-Robots-Tag"),
      "noindex, nofollow",
      `${removedOrUnknown} robots header`,
    );
  }

  // Private routes return X-Robots-Tag: noindex, nofollow
  for (const privPath of ["/login", "/privileged", "/nhost.html"]) {
    const privRes = await worker.fetch(new Request(`https://litera.local${privPath}`), env, ctx);
    assert.equal(privRes.status, 200, `${privPath} status`);
    assert.equal(privRes.headers.get("X-Robots-Tag"), "noindex, nofollow");
  }

  // Review moderation endpoint rejects cross-origin (403) and unauthenticated (401)
  const modCross = await worker.fetch(
    new Request("https://litera.local/api/moderate-feedback", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Хорошая книга" }),
    }),
    env,
    ctx,
  );
  assert.equal(modCross.status, 403);

  const modUnauth = await worker.fetch(
    new Request("https://litera.local/api/moderate-feedback", {
      method: "POST",
      headers: {
        Origin: "https://litera.local",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "Хорошая книга" }),
    }),
    env,
    ctx,
  );
  assert.equal(modUnauth.status, 401);
});
