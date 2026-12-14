import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseEnvFile(filePath) {
  const result = {};
  if (!fs.existsSync(filePath)) return result;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val && !val.includes("{{")) {
      result[key] = val;
    }
  }
  return result;
}

const fileEnv = parseEnvFile(path.resolve(rootDir, ".env"));
const env = { ...fileEnv, ...process.env };

const SUPABASE_URL =
  env.SUPABASE_URL ||
  env.VITE_SUPABASE_URL ||
  "https://qgxiisgzwcsevzyaoxvl.supabase.co";
const SUPABASE_KEY =
  env.SUPABASE_SECRET_KEY ||
  env.SUPABASE_SERVICE_ROLE_KEY ||
  env.VITE_SUPABASE_ANON_KEY;

const NHOST_SUBDOMAIN = env.NHOST_SUBDOMAIN || env.VITE_NHOST_SUBDOMAIN;
const NHOST_REGION = env.NHOST_REGION || env.VITE_NHOST_REGION;
const NHOST_ADMIN_SECRET =
  env.NHOST_ADMIN_SECRET && !env.NHOST_ADMIN_SECRET.includes("{{")
    ? env.NHOST_ADMIN_SECRET
    : "";

if (!SUPABASE_KEY || !NHOST_SUBDOMAIN || !NHOST_REGION || !NHOST_ADMIN_SECRET) {
  throw new Error(
    "Missing required migration credentials (SUPABASE_SECRET_KEY, NHOST_SUBDOMAIN, NHOST_REGION, NHOST_ADMIN_SECRET).",
  );
}

const HASURA_BASE = `https://${NHOST_SUBDOMAIN}.hasura.${NHOST_REGION}.nhost.run`;
const GRAPHQL_URL = `https://${NHOST_SUBDOMAIN}.graphql.${NHOST_REGION}.nhost.run/v1`;

async function runSql(sql, { readOnly = false } = {}) {
  const res = await fetch(`${HASURA_BASE}/v2/query`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-hasura-admin-secret": NHOST_ADMIN_SECRET,
    },
    body: JSON.stringify({
      type: "run_sql",
      args: {
        source: "default",
        read_only: readOnly,
        sql,
      },
    }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  if (!res.ok) {
    throw new Error(`Hasura SQL error (${res.status}): ${text}`);
  }
  return json;
}

async function runMetadata(payload, { ignoreCodes = [] } = {}) {
  const res = await fetch(`${HASURA_BASE}/v1/metadata`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-hasura-admin-secret": NHOST_ADMIN_SECRET,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  if (!res.ok) {
    if (json?.code && ignoreCodes.includes(json.code)) {
      return { skipped: true, code: json.code, error: json.error };
    }
    throw new Error(`Hasura metadata error (${res.status}) for ${payload.type}: ${text}`);
  }
  return json;
}

async function fetchAllFromSupabase(table, { orderCol = null } = {}) {
  const rows = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const params = new URLSearchParams({
      select: "*",
      limit: String(pageSize),
      offset: String(offset),
    });
    if (orderCol) {
      params.set("order", `${orderCol}.asc`);
    }
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${params}`, {
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Supabase fetch ${table} failed (${res.status}): ${errText}`);
    }
    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    rows.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }
  return rows;
}

const TABLES_CONFIG = [
  {
    name: "user",
    columns: ["id", "created_at", "firstName", "lastName", "email", "password_hash", "adresses", "phone", "status", "role"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "books",
    columns: ["id", "created_at", "price", "name", "image", "publisher", "info"],
    orderCol: "id",
    overridingSystemValue: true,
    chunkSize: 200,
  },
  {
    name: "coupons",
    columns: ["id", "created_at", "starts_at", "ends_at", "code", "name", "action"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "cart",
    columns: ["id", "created_at", "link", "price", "image", "title", "shop", "quantity", "user_id"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "orders_in_progress",
    columns: ["id", "created_at", "user_id", "content", "status", "link"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "order_coupons",
    columns: ["id", "order_id", "coupon_id", "created_at"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "announcements",
    columns: ["id", "created_at", "user_id", "content_ru", "content_en", "from", "until"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "feedbacks",
    columns: ["id", "created_at", "user_first_name", "user_last_name", "feedback", "stars", "user_id", "ststus", "feedback_ru", "feedback_en"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "inquiries",
    columns: ["id", "created_at", "interlocutors_info", "chat", "notifications_admin", "notifications_user"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "books_on_home_page",
    columns: ["id", "created_at", "books"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "book_picks",
    columns: ["id", "created_at", "books"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "discounts",
    columns: ["id", "created_at", "books"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "new_books",
    columns: ["id", "created_at", "books"],
    orderCol: "created_at",
    chunkSize: 100,
  },
  {
    name: "exchange_rate",
    columns: ["id", "base_currency", "quote_currency", "rate", "rate_date", "updated_at"],
    orderCol: "updated_at",
    chunkSize: 100,
  },
];

function stripNul(str) {
  return str.replace(/\\u0000/g, "");
}

function makeDollarTag(payloadStr) {
  let tag;
  do {
    tag = `$MIG_${crypto.randomBytes(6).toString("hex")}$`;
  } while (payloadStr.includes(tag));
  return tag;
}

async function migrateAllData() {
  console.log("=== Step 1A: Migrating data from Supabase to Nhost ===");
  const countsReport = [];

  for (const cfg of TABLES_CONFIG) {
    const rows = await fetchAllFromSupabase(cfg.name, { orderCol: cfg.orderCol });
    if (rows.length > 0) {
      const colList = cfg.columns.map((c) => `"${c}"`).join(", ");
      const overrideClause = cfg.overridingSystemValue ? "OVERRIDING SYSTEM VALUE" : "";

      for (let i = 0; i < rows.length; i += cfg.chunkSize) {
        const chunk = rows.slice(i, i + cfg.chunkSize).map((row) => {
          const cleanRow = {};
          for (const col of cfg.columns) {
            if (row[col] !== undefined) {
              if (cfg.name === "user" && col === "role" && typeof row[col] !== "string" && row[col] !== null) {
                cleanRow[col] = JSON.stringify(row[col]);
              } else {
                cleanRow[col] = row[col];
              }
            }
          }
          return cleanRow;
        });

        const jsonStr = stripNul(JSON.stringify(chunk));
        const tag = makeDollarTag(jsonStr);
        const sql = `
INSERT INTO public."${cfg.name}" (${colList})
${overrideClause}
SELECT ${colList}
FROM json_populate_recordset(NULL::public."${cfg.name}", ${tag}${jsonStr}${tag}::json)
ON CONFLICT ("id") DO NOTHING;
`;
        await runSql(sql);
      }
    }

    if (cfg.name === "books") {
      await runSql(
        `SELECT setval(pg_get_serial_sequence('public.books', 'id'), COALESCE((SELECT MAX(id) FROM public.books), 1), true);`,
      );
    }

    const cntRes = await runSql(`SELECT count(*) FROM public."${cfg.name}";`, { readOnly: true });
    const nhostCount = Number(cntRes?.result?.[1]?.[0] ?? 0);
    countsReport.push({ table: cfg.name, supabase: rows.length, nhost: nhostCount });
    console.log(`  ${cfg.name}: supabase=${rows.length}, nhost=${nhostCount}`);
    if (nhostCount < rows.length) {
      throw new Error(`Row count mismatch on table ${cfg.name}: supabase=${rows.length}, nhost=${nhostCount}`);
    }
  }

  return countsReport;
}

async function createHelperFunctions() {
  console.log("=== Step 1B: Creating PostgreSQL helper functions in Nhost ===");

  const searchBooksFnSql = `
CREATE OR REPLACE FUNCTION public.search_books(
  p_patterns_json text DEFAULT '[]',
  p_extra_patterns_json text DEFAULT '[]',
  p_require_image boolean DEFAULT true,
  p_limit integer DEFAULT 150
)
RETURNS SETOF public.books
LANGUAGE sql
STABLE
AS $$
  WITH parsed AS (
    SELECT
      COALESCE(
        (SELECT array_agg(val) FROM json_array_elements_text(COALESCE(NULLIF(p_patterns_json, ''), '[]')::json) AS t(val)),
        ARRAY[]::text[]
      ) AS main_pats,
      COALESCE(
        (SELECT array_agg(val) FROM json_array_elements_text(COALESCE(NULLIF(p_extra_patterns_json, ''), '[]')::json) AS t(val)),
        ARRAY[]::text[]
      ) AS extra_pats
  )
  SELECT b.*
  FROM public.books b
  CROSS JOIN parsed p
  WHERE
    (NOT COALESCE(p_require_image, true) OR b.image IS NOT NULL)
    AND (
      (cardinality(p.main_pats) = 0 AND cardinality(p.extra_pats) = 0)
      OR (
        cardinality(p.main_pats) > 0 AND (
          b.name ILIKE ANY (p.main_pats)
          OR COALESCE(b.info->>'author', '') ILIKE ANY (p.main_pats)
          OR COALESCE(b.info->>'series', '') ILIKE ANY (p.main_pats)
          OR COALESCE(b.info->>'genre', '') ILIKE ANY (p.main_pats)
          OR b.publisher ILIKE ANY (p.main_pats)
        )
      )
      OR (
        cardinality(p.extra_pats) > 0 AND (
          b.publisher ILIKE ANY (p.extra_pats)
          OR COALESCE(b.info->>'code', '') ILIKE ANY (p.extra_pats)
          OR COALESCE(b.info->>'isbn', '') ILIKE ANY (p.extra_pats)
        )
      )
    )
  ORDER BY b.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 150), 1), 500);
$$;
`;
  await runSql(searchBooksFnSql);

  const findInquiriesFnSql = `
CREATE OR REPLACE FUNCTION public.find_inquiries(
  p_user_id text DEFAULT NULL,
  p_user_email text DEFAULT NULL,
  p_admin_id text DEFAULT NULL
)
RETURNS SETOF public.inquiries
LANGUAGE sql
STABLE
AS $$
  SELECT i.*
  FROM public.inquiries i
  WHERE
    (NULLIF(trim(COALESCE(p_user_id, '')), '') IS NULL OR i.interlocutors_info->>'userId' = trim(p_user_id))
    AND (NULLIF(trim(COALESCE(p_user_email, '')), '') IS NULL OR lower(COALESCE(i.interlocutors_info->>'userEmail', '')) = lower(trim(p_user_email)))
    AND (NULLIF(trim(COALESCE(p_admin_id, '')), '') IS NULL OR i.interlocutors_info->>'adminId' = trim(p_admin_id))
  ORDER BY i.created_at DESC;
$$;
`;
  await runSql(findInquiriesFnSql);
  console.log("  Created search_books and find_inquiries functions.");
}

async function configureHasuraMetadata() {
  console.log("=== Step 1C: Tracking tables, functions, and setting public permissions ===");

  // 1. Track public.user with custom_name app_users to avoid conflict with auth.users root field `user`
  await runMetadata(
    {
      type: "pg_track_table",
      args: {
        source: "default",
        table: { schema: "public", name: "user" },
        configuration: {
          custom_name: "app_users",
          custom_root_fields: {
            select: "app_users",
            select_by_pk: "app_users_by_pk",
            select_aggregate: "app_users_aggregate",
            insert: "insert_app_users",
            insert_one: "insert_app_users_one",
            update: "update_app_users",
            update_by_pk: "update_app_users_by_pk",
            delete: "delete_app_users",
            delete_by_pk: "delete_app_users_by_pk",
          },
        },
      },
    },
    { ignoreCodes: ["already-tracked"] },
  );

  // Ensure custom configuration is applied even if previously tracked
  await runMetadata({
    type: "pg_set_table_customization",
    args: {
      source: "default",
      table: { schema: "public", name: "user" },
      configuration: {
        custom_name: "app_users",
        custom_root_fields: {
          select: "app_users",
          select_by_pk: "app_users_by_pk",
          select_aggregate: "app_users_aggregate",
          insert: "insert_app_users",
          insert_one: "insert_app_users_one",
          update: "update_app_users",
          update_by_pk: "update_app_users_by_pk",
          delete: "delete_app_users",
          delete_by_pk: "delete_app_users_by_pk",
        },
      },
    },
  });

  // 2. Track the remaining 13 tables
  for (const cfg of TABLES_CONFIG) {
    if (cfg.name === "user") continue;
    await runMetadata(
      {
        type: "pg_track_table",
        args: {
          source: "default",
          table: { schema: "public", name: cfg.name },
        },
      },
      { ignoreCodes: ["already-tracked"] },
    );
  }

  // 3. Track helper SQL functions
  for (const fnName of ["search_books", "find_inquiries"]) {
    await runMetadata(
      {
        type: "pg_track_function",
        args: {
          source: "default",
          function: { schema: "public", name: fnName },
          configuration: { exposed_as: "query" },
        },
      },
      { ignoreCodes: ["already-tracked"] },
    );
  }

  // 4. Permissions for `public` role
  const readWriteTables = new Set([
    "user",
    "cart",
    "orders_in_progress",
    "order_coupons",
    "coupons",
    "announcements",
    "feedbacks",
    "inquiries",
  ]);
  const deletableTables = new Set([
    "cart",
    "coupons",
    "announcements",
    "feedbacks",
    "orders_in_progress",
    "user",
  ]);

  for (const cfg of TABLES_CONFIG) {
    const tableRef = { schema: "public", name: cfg.name };

    await runMetadata(
      {
        type: "pg_drop_select_permission",
        args: { source: "default", table: tableRef, role: "public" },
      },
      { ignoreCodes: ["permission-denied", "not-found", "not-exists"] },
    );
    await runMetadata({
      type: "pg_create_select_permission",
      args: {
        source: "default",
        table: tableRef,
        role: "public",
        permission: {
          columns: "*",
          filter: {},
          allow_aggregations: true,
        },
      },
    });

    if (readWriteTables.has(cfg.name)) {
      await runMetadata(
        {
          type: "pg_drop_insert_permission",
          args: { source: "default", table: tableRef, role: "public" },
        },
        { ignoreCodes: ["permission-denied", "not-found", "not-exists"] },
      );
      await runMetadata({
        type: "pg_create_insert_permission",
        args: {
          source: "default",
          table: tableRef,
          role: "public",
          permission: {
            check: {},
            columns: "*",
          },
        },
      });

      await runMetadata(
        {
          type: "pg_drop_update_permission",
          args: { source: "default", table: tableRef, role: "public" },
        },
        { ignoreCodes: ["permission-denied", "not-found", "not-exists"] },
      );
      await runMetadata({
        type: "pg_create_update_permission",
        args: {
          source: "default",
          table: tableRef,
          role: "public",
          permission: {
            filter: {},
            check: {},
            columns: "*",
          },
        },
      });
    }

    if (deletableTables.has(cfg.name)) {
      await runMetadata(
        {
          type: "pg_drop_delete_permission",
          args: { source: "default", table: tableRef, role: "public" },
        },
        { ignoreCodes: ["permission-denied", "not-found", "not-exists"] },
      );
      await runMetadata({
        type: "pg_create_delete_permission",
        args: {
          source: "default",
          table: tableRef,
          role: "public",
          permission: {
            filter: {},
          },
        },
      });
    }
  }

  // Function permissions for `public` role (when Hasura function permission enforcement is enabled)
  for (const fnName of ["search_books", "find_inquiries"]) {
    await runMetadata(
      {
        type: "pg_create_function_permission",
        args: {
          source: "default",
          function: { schema: "public", name: fnName },
          role: "public",
        },
      },
      { ignoreCodes: ["already-exists", "not-supported", "validation-failed"] },
    );
  }

  console.log("  Hasura metadata and public permissions configured.");
}

async function smokeTestGraphQL() {
  console.log("=== Step 1D: Smoke-testing Nhost GraphQL (public role + schema introspection) ===");

  const pubQuery = `
    query SmokePublic($pats: String!, $extra: String!) {
      books(limit: 2, order_by: { id: asc }) { id name price publisher }
      search_books(args: { p_patterns_json: $pats, p_extra_patterns_json: $extra, p_require_image: true, p_limit: 3 }) {
        id name publisher
      }
      app_users(limit: 2) { id firstName email status role }
      find_inquiries(args: { p_admin_id: null, p_user_email: null, p_user_id: null }) { id }
      exchange_rate(limit: 1) { id base_currency quote_currency rate }
      books_on_home_page(limit: 1) { id }
      coupons(limit: 1) { code }
      announcements(limit: 1) { id }
    }
  `;

  const pubRes = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: pubQuery,
      variables: {
        pats: JSON.stringify(["%Идиот%"]),
        extra: JSON.stringify([]),
      },
    }),
  });
  const pubJson = await pubRes.json();
  if (!pubRes.ok || pubJson.errors) {
    throw new Error(`Public GraphQL smoke test failed: ${JSON.stringify(pubJson)}`);
  }
  console.log("  Public GraphQL OK:", JSON.stringify({
    booksCount: pubJson.data.books?.length,
    searchCount: pubJson.data.search_books?.length,
    appUsersCount: pubJson.data.app_users?.length,
    inquiriesCount: pubJson.data.find_inquiries?.length,
    exchangeRate: pubJson.data.exchange_rate?.[0]?.rate,
    couponCode: pubJson.data.coupons?.[0]?.code,
  }));

  // Introspect app_users input/mutation types via admin secret
  const introRes = await fetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-hasura-admin-secret": NHOST_ADMIN_SECRET,
    },
    body: JSON.stringify({
      query: `
        query IntrospectAppUsers {
          mutationFields: __type(name: "mutation_root") {
            fields { name args { name type { name kind ofType { name kind ofType { name } } } } }
          }
        }
      `,
    }),
  });
  const introJson = await introRes.json();
  const appUserMutations = (introJson.data?.mutationFields?.fields || []).filter((f) =>
    f.name.includes("app_users"),
  );
  console.log(
    "  app_users mutations:",
    appUserMutations.map((f) => `${f.name}(${f.args.map((a) => a.name).join(", ")})`),
  );
}

async function main() {
  await migrateAllData();
  await createHelperFunctions();
  await configureHasuraMetadata();
  await smokeTestGraphQL();
  console.log("=== Step 1 COMPLETE ===");
}

main().catch((err) => {
  console.error("MIGRATION FAILED:", err);
  process.exit(1);
});
