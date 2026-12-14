import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCatalogOrderBy,
  buildCatalogWhere,
  clearCatalogFacetsCache,
  handleCatalogRoute,
  parseCatalogQuery,
  shapeFacetsResponse,
} from "../server/catalogRoutes.js";

test("parseCatalogQuery preserves commas in publishers/genres and clamps pagination & bounds", () => {
  const sp = new URLSearchParams();
  sp.set("q", "  ёжик в тумане  ");
  sp.append("publisher", "Издательство А, Б");
  sp.append("publisher", "МИФ");
  sp.append("publisher", "МИФ");
  sp.append("genre", "Проза, классика");
  sp.append("year", "2024");
  sp.append("year", "1800");
  sp.append("year", "2025");
  sp.set("yearFrom", "2020");
  sp.set("yearTo", "2026");
  sp.set("minPrice", "0");
  sp.set("maxPrice", "19,5");
  sp.set("sort", "price_asc");
  sp.set("page", "999999");
  sp.set("pageSize", "120");

  const parsed = parseCatalogQuery(sp);
  assert.equal(parsed.q, "ёжик в тумане");
  assert.deepEqual(parsed.publishers, ["Издательство А, Б", "МИФ"]);
  assert.deepEqual(parsed.genres, ["Проза, классика"]);
  assert.deepEqual(parsed.years, [2024, 2025]);
  assert.equal(parsed.yearFrom, 2020);
  assert.equal(parsed.yearTo, 2026);
  assert.equal(parsed.minPrice, 0);
  assert.equal(parsed.maxPrice, 19.5);
  assert.equal(parsed.sort, "price_asc");
  assert.equal(parsed.page, 10000);
  assert.equal(parsed.pageSize, 60);

  const fallback = parseCatalogQuery(
    new URLSearchParams("minPrice=&maxPrice=-5&sort=unknown&page=0&pageSize=0"),
  );
  assert.equal(fallback.minPrice, null);
  assert.equal(fallback.maxPrice, null);
  assert.equal(fallback.sort, "default");
  assert.equal(fallback.page, 1);
  assert.equal(fallback.pageSize, 1);
});

test("buildCatalogWhere normalizes yo/e, escapes SQL wildcards, and applies multi-facet predicates", () => {
  const where = buildCatalogWhere({
    q: "Ёлка 100%_тест",
    minPrice: 5,
    maxPrice: 30,
    publishers: ["АСТ", "МИФ"],
    genres: ["Сказки"],
    years: [2025],
    yearFrom: 2022,
    yearTo: 2026,
  });

  assert.deepEqual(where, {
    _and: [
      { name_norm: { _ilike: "%елка%" } },
      { name_norm: { _ilike: "%100\\%\\_тест%" } },
      { price: { _gte: 5 } },
      { price: { _lte: 30 } },
      { publisher: { _in: ["АСТ", "МИФ"] } },
      { genre: { _eq: "Сказки" } },
      { year: { _eq: 2025 } },
      { year: { _gte: 2022 } },
      { year: { _lte: 2026 } },
    ],
  });

  assert.deepEqual(buildCatalogWhere({}), {});
});

test("buildCatalogOrderBy and shapeFacetsResponse format sorting and facets correctly", () => {
  assert.deepEqual(buildCatalogOrderBy("price_asc"), [
    { price: "asc" },
    { id: "asc" },
  ]);
  assert.deepEqual(buildCatalogOrderBy("price_desc"), [
    { price: "desc" },
    { id: "desc" },
  ]);
  assert.deepEqual(buildCatalogOrderBy("year_desc"), [
    { year: "desc_nulls_last" },
    { id: "desc" },
  ]);
  assert.deepEqual(buildCatalogOrderBy("title_asc"), [
    { name: "asc" },
    { id: "asc" },
  ]);
  assert.deepEqual(buildCatalogOrderBy("default"), [{ id: "desc" }]);

  const facets = shapeFacetsResponse([
    { facet_type: "price_min", facet_value: "1.25", book_count: 8946 },
    { facet_type: "price_max", facet_value: "178.57", book_count: 8946 },
    { facet_type: "publisher", facet_value: "МИФ", book_count: 150 },
    { facet_type: "publisher", facet_value: "АСТ", book_count: 306 },
    { facet_type: "genre", facet_value: "Сказки", book_count: 122 },
    { facet_type: "year", facet_value: "2023", book_count: 354 },
    { facet_type: "year", facet_value: "2026", book_count: 807 },
  ]);

  assert.equal(facets.totalBooks, 8946);
  assert.deepEqual(facets.priceRange, { min: 1.25, max: 178.57 });
  assert.equal(facets.publishers[0].value, "АСТ");
  assert.equal(facets.publishers[1].value, "МИФ");
  assert.deepEqual(facets.genres, [{ value: "Сказки", count: 122 }]);
  assert.deepEqual(
    facets.years.map((y) => y.value),
    [2026, 2023],
  );
});

test("handleCatalogRoute serves /api/catalog, /api/catalog/facets, ETag 304, and rejects POST with 405", async (t) => {
  clearCatalogFacetsCache();
  const originalFetch = globalThis.fetch;
  let facetsQueries = 0;

  t.after(() => {
    globalThis.fetch = originalFetch;
    clearCatalogFacetsCache();
  });

  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init?.body || "{}");
    const q = String(body.query || "");
    if (q.includes("catalog_facets_view")) {
      facetsQueries += 1;
      return new Response(
        JSON.stringify({
          data: {
            catalog_facets_view: [
              { facet_type: "price_min", facet_value: "2.5", book_count: 10 },
              { facet_type: "price_max", facet_value: "50", book_count: 10 },
              { facet_type: "publisher", facet_value: "Попурри", book_count: 4 },
              { facet_type: "genre", facet_value: "Классическая проза", book_count: 3 },
              { facet_type: "year", facet_value: "2025", book_count: 5 },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (q.includes("catalog_books_view")) {
      assert.equal(body.variables?.limit, 24);
      assert.equal(body.variables?.offset, 0);
      return new Response(
        JSON.stringify({
          data: {
            catalog_books_view: [
              {
                id: 35544,
                name: "Преступление и наказание",
                price: 14.5,
                publisher: "АСТ",
                image: "https://cdn.example/crime.jpg",
                author: "Ф. М. Достоевский",
                genre: "Классическая проза",
                year: 2025,
                series: "Классика",
              },
            ],
            catalog_books_view_aggregate: { aggregate: { count: 1 } },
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

  // Method guard -> 405
  const postRes = await handleCatalogRoute(
    new Request("https://litera.local/api/catalog", { method: "POST" }),
    env,
    new URL("https://litera.local/api/catalog"),
  );
  assert.equal(postRes.status, 405);

  // Facets -> 200 + ETag + 304 + memory cache hit
  const facetsUrl = new URL("https://litera.local/api/catalog/facets");
  const facetsRes = await handleCatalogRoute(
    new Request(facetsUrl.toString()),
    env,
    facetsUrl,
  );
  assert.equal(facetsRes.status, 200);
  const facetsEtag = facetsRes.headers.get("ETag");
  assert.ok(facetsEtag);
  const facetsJson = await facetsRes.json();
  assert.equal(facetsJson.totalBooks, 10);
  assert.equal(facetsJson.publishers[0].value, "Попурри");

  const facets304 = await handleCatalogRoute(
    new Request(facetsUrl.toString(), {
      headers: { "If-None-Match": facetsEtag },
    }),
    env,
    facetsUrl,
  );
  assert.equal(facets304.status, 304);
  assert.equal(facetsQueries, 1);

  // Catalog items -> 200 + ETag + 304
  const catUrl = new URL(
    "https://litera.local/api/catalog?q=преступление&minPrice=10&maxPrice=20&genre=Классическая%20проза&sort=price_asc&page=1",
  );
  const catRes = await handleCatalogRoute(
    new Request(catUrl.toString()),
    env,
    catUrl,
  );
  assert.equal(catRes.status, 200);
  const catEtag = catRes.headers.get("ETag");
  assert.ok(catEtag);
  const catJson = await catRes.json();
  assert.equal(catJson.total, 1);
  assert.equal(catJson.items[0].url, "/book/35544");
  assert.equal(catJson.items[0].year, 2025);

  const cat304 = await handleCatalogRoute(
    new Request(catUrl.toString(), {
      headers: { "If-None-Match": catEtag },
    }),
    env,
    catUrl,
  );
  assert.equal(cat304.status, 304);
});
