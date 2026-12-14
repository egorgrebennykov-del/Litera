import process from "node:process";
import "dotenv/config";
import { hasuraGraphQL, resolveNhostConfig } from "../server/hasuraProxy.js";

const SETUP_DDL_SQL = `
CREATE INDEX IF NOT EXISTS books_price_idx ON public.books (price);
CREATE INDEX IF NOT EXISTS books_publisher_idx ON public.books (publisher);

CREATE OR REPLACE VIEW public.catalog_books_view AS
SELECT
  b.id,
  b.name,
  translate(lower(COALESCE(b.name, '')), 'ё', 'е') AS name_norm,
  b.price,
  NULLIF(btrim(b.publisher), '') AS publisher,
  b.image,
  NULLIF(btrim(b.info->>'author'), '') AS author,
  CASE
    WHEN btrim(COALESCE(b.info->>'genre', '')) ~ '^[0-9.,[:space:]-]+$' THEN NULL
    ELSE NULLIF(btrim(b.info->>'genre'), '')
  END AS genre,
  (
    SELECT MAX(m[1]::int)
    FROM regexp_matches(
      translate(COALESCE(b.info->>'year', ''), E' \\t\\r\\n' || chr(160) || chr(8239), ''),
      '((?:19|20)[0-9]{2})',
      'g'
    ) AS m
    WHERE m[1]::int BETWEEN 1900 AND 2035
  ) AS year,
  NULLIF(btrim(b.info->>'series'), '') AS series
FROM public.books b
WHERE b.image IS NOT NULL AND b.image <> '';

CREATE OR REPLACE VIEW public.catalog_facets_view AS
SELECT 'publisher'::text AS facet_type, publisher AS facet_value, COUNT(*)::int AS book_count
FROM public.catalog_books_view
WHERE publisher IS NOT NULL
GROUP BY publisher
UNION ALL
SELECT 'genre'::text AS facet_type, genre AS facet_value, COUNT(*)::int AS book_count
FROM public.catalog_books_view
WHERE genre IS NOT NULL
GROUP BY genre
UNION ALL
SELECT 'year'::text AS facet_type, year::text AS facet_value, COUNT(*)::int AS book_count
FROM public.catalog_books_view
WHERE year IS NOT NULL
GROUP BY year
UNION ALL
SELECT 'price_min'::text AS facet_type, COALESCE(MIN(price), 0)::text AS facet_value, COUNT(*)::int AS book_count
FROM public.catalog_books_view
UNION ALL
SELECT 'price_max'::text AS facet_type, COALESCE(MAX(price), 0)::text AS facet_value, COUNT(*)::int AS book_count
FROM public.catalog_books_view;
`;

function resolveEndpoints() {
  const { subdomain, region, graphqlUrl, adminSecret } = resolveNhostConfig(
    process.env,
  );
  const queryUrl = graphqlUrl.includes("/v1/graphql")
    ? graphqlUrl.replace(/\/v1\/graphql$/, "/v2/query")
    : `https://${subdomain}.hasura.${region}.nhost.run/v2/query`;
  const metadataUrl = graphqlUrl.includes("/v1/graphql")
    ? graphqlUrl.replace(/\/v1\/graphql$/, "/v1/metadata")
    : `https://${subdomain}.hasura.${region}.nhost.run/v1/metadata`;

  return { graphqlUrl, queryUrl, metadataUrl, adminSecret };
}

async function postHasuraJson(endpointUrl, adminSecret, payload) {
  const res = await fetch(endpointUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-hasura-admin-secret": adminSecret,
    },
    body: JSON.stringify(payload),
  });
  const json = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, json };
}

async function trackViewIfNeeded(metadataUrl, adminSecret, tableName) {
  const { ok, status, json } = await postHasuraJson(metadataUrl, adminSecret, {
    type: "pg_track_table",
    args: {
      source: "default",
      table: { schema: "public", name: tableName },
    },
  });

  if (ok) {
    console.log(`Tracked public.${tableName} in Hasura.`);
    return;
  }

  const code = String(json?.code || "");
  const message = String(json?.error || "");
  if (code === "already-tracked" || /already tracked/i.test(message)) {
    console.log(`public.${tableName} is already tracked in Hasura.`);
    return;
  }

  throw new Error(
    `Failed to track public.${tableName} (status=${status}): ${JSON.stringify(json)}`,
  );
}

async function verifyAnonymousRejected(graphqlUrl) {
  for (const check of [
    {
      name: "catalog_books_view",
      query: "{ catalog_books_view(limit: 1) { id name } }",
    },
    {
      name: "catalog_facets_view",
      query: "{ catalog_facets_view(limit: 1) { facet_type facet_value } }",
    },
  ]) {
    const res = await fetch(graphqlUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: check.query }),
    });
    const json = await res.json().catch(() => null);
    const leaked =
      res.ok && json?.data && !json?.errors && json.data[check.name] !== undefined;
    if (leaked) {
      throw new Error(
        `Anonymous GraphQL unexpectedly exposed ${check.name}: ${JSON.stringify(json)}`,
      );
    }
    console.log(
      `Anonymous GraphQL (${check.name}) rejected (status=${res.status}): ${json?.errors?.[0]?.message || "denied"}`,
    );
  }
}

async function verifyAdminQueries() {
  const catalogData = await hasuraGraphQL(
    process.env,
    `query VerifyCatalogBooks {
      catalog_books_view(limit: 3, order_by: { id: desc }) {
        id
        name
        price
        publisher
        author
        genre
        year
      }
      catalog_books_view_aggregate {
        aggregate {
          count
        }
      }
      catalog_facets_view(where: { facet_type: { _in: ["price_min", "price_max", "year"] } }, limit: 10) {
        facet_type
        facet_value
        book_count
      }
    }`,
  );

  const count = catalogData?.catalog_books_view_aggregate?.aggregate?.count ?? 0;
  const sampleBooks = catalogData?.catalog_books_view || [];
  const sampleFacets = catalogData?.catalog_facets_view || [];
  console.log(`catalog_books_view_aggregate count: ${count}`);
  console.log(`Sample catalog_books_view (${sampleBooks.length}):`, sampleBooks);
  console.log(`Sample catalog_facets_view (${sampleFacets.length}):`, sampleFacets);

  if (count <= 0 || sampleBooks.length === 0 || sampleFacets.length === 0) {
    throw new Error("Admin GraphQL verification returned empty catalog data.");
  }
}

async function main() {
  const { graphqlUrl, queryUrl, metadataUrl, adminSecret } = resolveEndpoints();
  if (!adminSecret) {
    throw new Error("Missing NHOST_ADMIN_SECRET in environment");
  }

  console.log("Creating indexes, catalog_books_view, and catalog_facets_view...");
  const ddlResult = await postHasuraJson(queryUrl, adminSecret, {
    type: "run_sql",
    args: { source: "default", sql: SETUP_DDL_SQL, read_only: false },
  });
  if (!ddlResult.ok || ddlResult.json?.error || ddlResult.json?.internal?.error) {
    throw new Error(
      `DDL run_sql failed (${ddlResult.status}): ${JSON.stringify(ddlResult.json)}`,
    );
  }
  console.log("DDL applied successfully.");

  await trackViewIfNeeded(metadataUrl, adminSecret, "catalog_books_view");
  await trackViewIfNeeded(metadataUrl, adminSecret, "catalog_facets_view");

  const reloadResult = await postHasuraJson(metadataUrl, adminSecret, {
    type: "reload_metadata",
    args: { reload_sources: true },
  });
  if (!reloadResult.ok || reloadResult.json?.error) {
    throw new Error(
      `reload_metadata failed (${reloadResult.status}): ${JSON.stringify(reloadResult.json)}`,
    );
  }
  console.log("Hasura metadata reloaded.");

  await verifyAnonymousRejected(graphqlUrl);
  await verifyAdminQueries();
  console.log("Catalog views and permissions verified.");
}

main().catch((err) => {
  console.error("Catalog view setup failed:", err);
  process.exit(1);
});
