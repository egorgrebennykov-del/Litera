import test from "node:test";
import assert from "node:assert/strict";
import {
  PUBLIC_COLUMNS,
  resolveCanonicalTable,
  translatePostgrest,
  handleRestProxy,
} from "../server/hasuraProxy.js";

test("PUBLIC_COLUMNS never includes password_hash and covers all 14 tables", () => {
  const expectedTables = [
    "announcements",
    "book_picks",
    "books",
    "books_on_home_page",
    "cart",
    "coupons",
    "discounts",
    "exchange_rate",
    "feedbacks",
    "inquiries",
    "new_books",
    "order_coupons",
    "orders_in_progress",
    "user",
  ];
  for (const tbl of expectedTables) {
    assert.ok(Array.isArray(PUBLIC_COLUMNS[tbl]), `missing PUBLIC_COLUMNS.${tbl}`);
    assert.ok(
      !PUBLIC_COLUMNS[tbl].includes("password_hash"),
      `password_hash leaked in PUBLIC_COLUMNS.${tbl}`,
    );
  }
});

test("resolveCanonicalTable maps app_users to user", () => {
  assert.equal(resolveCanonicalTable("app_users"), "user");
  assert.equal(resolveCanonicalTable("books"), "books");
});

test("translatePostgrest maps PostgREST queries to Hasura GraphQL cleanly", () => {
  const url = new URL(
    "https://litera.local/rest/v1/books?select=id,name,price&image=not.is.null&order=id.desc&limit=10",
  );
  const translated = translatePostgrest({
    method: "GET",
    pathname: "/rest/v1/books",
    searchParams: url.searchParams,
  });
  assert.equal(translated.root, "books");
  assert.match(translated.gql, /_is_null: false/);
  assert.match(translated.gql, /order_by: \[\{ id: desc \}\]/);
  assert.match(translated.gql, /limit: 10/);

  const userUrl = new URL("https://litera.local/rest/v1/user?id=eq.u1");
  const userTranslated = translatePostgrest({
    method: "GET",
    pathname: "/rest/v1/user",
    searchParams: userUrl.searchParams,
  });
  assert.equal(userTranslated.root, "app_users");
  assert.ok(!userTranslated.gql.includes("password_hash"));

  assert.throws(
    () =>
      translatePostgrest({
        method: "GET",
        pathname: "/rest/v1/no_such_table",
        searchParams: new URLSearchParams(),
      }),
    (err) => err.status === 404,
  );
});

test("handleRestProxy emits weak ETag, 304 Not Modified, and strips password_hash", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init?.body || "{}");
    const q = String(body.query || "");
    if (q.includes("books")) {
      return new Response(
        JSON.stringify({
          data: {
            books: [
              {
                id: 35544,
                name: "Евгений Онегин",
                price: 12.5,
                publisher: "АСТ",
                image: "/img/1.jpg",
                info: { author: "Пушкин А.С." },
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (q.includes("app_users")) {
      return new Response(
        JSON.stringify({
          data: {
            app_users: [
              {
                id: "u-1",
                firstName: "Иван",
                lastName: "Петров",
                email: "ivan@example.com",
                password_hash: "SECRET_SHOULD_BE_STRIPPED",
                status: "user",
                role: '["user"]',
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 });
  };

  const env = {
    NHOST_GRAPHQL_URL: "https://mock.hasura.nhost.run/v1/graphql",
    NHOST_ADMIN_SECRET: "mock-secret",
  };

  const firstRes = await handleRestProxy(
    new Request("https://litera.local/rest/v1/books?limit=3", { method: "GET" }),
    env,
  );
  assert.equal(firstRes.status, 200);
  const etag = firstRes.headers.get("ETag");
  assert.ok(etag && etag.startsWith('W/"'), "expected weak SHA-256 ETag");
  const booksPayload = await firstRes.json();
  assert.equal(booksPayload.length, 1);
  assert.equal(booksPayload[0].id, 35544);

  const notModRes = await handleRestProxy(
    new Request("https://litera.local/rest/v1/books?limit=3", {
      method: "GET",
      headers: { "If-None-Match": etag },
    }),
    env,
  );
  assert.equal(notModRes.status, 304);

  const userRes = await handleRestProxy(
    new Request("https://litera.local/rest/v1/user?id=eq.u-1", { method: "GET" }),
    env,
  );
  assert.equal(userRes.status, 200);
  const users = await userRes.json();
  assert.equal(users[0].password_hash, undefined);

  const unknownRes = await handleRestProxy(
    new Request("https://litera.local/rest/v1/unknown_tbl", { method: "GET" }),
    env,
  );
  assert.equal(unknownRes.status, 404);
});
