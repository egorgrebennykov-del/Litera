import workerEnv from "./workerEnv.js";

export const DEFAULT_NHOST_SUBDOMAIN = "obegxwkaubqkjhsjxnrs";
export const DEFAULT_NHOST_REGION = "eu-central-1";

function cleanConfigValue(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("{{")) return "";
  return trimmed;
}

export function resolveNhostConfig(env = null) {
  const procEnv =
    typeof globalThis !== "undefined" && globalThis.process?.env
      ? globalThis.process.env
      : {};

  const subdomain =
    cleanConfigValue(env?.NHOST_SUBDOMAIN) ||
    cleanConfigValue(env?.VITE_NHOST_SUBDOMAIN) ||
    cleanConfigValue(workerEnv?.NHOST_SUBDOMAIN) ||
    cleanConfigValue(procEnv.NHOST_SUBDOMAIN) ||
    cleanConfigValue(procEnv.VITE_NHOST_SUBDOMAIN) ||
    DEFAULT_NHOST_SUBDOMAIN;

  const region =
    cleanConfigValue(env?.NHOST_REGION) ||
    cleanConfigValue(env?.VITE_NHOST_REGION) ||
    cleanConfigValue(workerEnv?.NHOST_REGION) ||
    cleanConfigValue(procEnv.NHOST_REGION) ||
    cleanConfigValue(procEnv.VITE_NHOST_REGION) ||
    DEFAULT_NHOST_REGION;

  const graphqlUrl =
    cleanConfigValue(env?.NHOST_GRAPHQL_URL) ||
    cleanConfigValue(env?.VITE_NHOST_GRAPHQL_URL) ||
    cleanConfigValue(workerEnv?.NHOST_GRAPHQL_URL) ||
    cleanConfigValue(procEnv.NHOST_GRAPHQL_URL) ||
    cleanConfigValue(procEnv.VITE_NHOST_GRAPHQL_URL) ||
    `https://${subdomain}.graphql.${region}.nhost.run/v1`;

  // Admin secret is resolved strictly from runtime env/secrets, never bundled workerEnv.
  const adminSecret =
    cleanConfigValue(env?.NHOST_ADMIN_SECRET) ||
    cleanConfigValue(env?.HASURA_GRAPHQL_ADMIN_SECRET) ||
    cleanConfigValue(procEnv.NHOST_ADMIN_SECRET) ||
    cleanConfigValue(procEnv.HASURA_GRAPHQL_ADMIN_SECRET) ||
    "";

  return { subdomain, region, graphqlUrl, adminSecret };
}

export const PUBLIC_COLUMNS = {
  announcements: [
    "id",
    "created_at",
    "user_id",
    "content_ru",
    "content_en",
    "from",
    "until",
  ],
  book_picks: ["id", "created_at", "books"],
  books: [
    "id",
    "created_at",
    "price",
    "name",
    "image",
    "publisher",
    "info",
  ],
  books_on_home_page: ["id", "created_at", "books"],
  cart: [
    "id",
    "created_at",
    "link",
    "price",
    "image",
    "title",
    "shop",
    "quantity",
    "user_id",
  ],
  coupons: [
    "id",
    "created_at",
    "starts_at",
    "ends_at",
    "code",
    "name",
    "action",
  ],
  discounts: ["id", "created_at", "books"],
  exchange_rate: [
    "id",
    "base_currency",
    "quote_currency",
    "rate",
    "rate_date",
    "updated_at",
  ],
  feedbacks: [
    "id",
    "created_at",
    "user_first_name",
    "user_last_name",
    "feedback",
    "stars",
    "user_id",
    "ststus",
    "feedback_ru",
    "feedback_en",
  ],
  inquiries: [
    "id",
    "created_at",
    "interlocutors_info",
    "chat",
    "notifications_admin",
    "notifications_user",
  ],
  new_books: ["id", "created_at", "books"],
  order_coupons: ["id", "order_id", "coupon_id", "created_at"],
  orders_in_progress: [
    "id",
    "created_at",
    "user_id",
    "content",
    "status",
    "link",
  ],
  // Strictly excludes `password_hash` so credential hashes can never leave the server.
  user: [
    "id",
    "created_at",
    "firstName",
    "lastName",
    "email",
    "adresses",
    "phone",
    "status",
    "role",
  ],
};

export const PUBLIC_CACHEABLE_TABLES = new Set([
  "books",
  "books_on_home_page",
  "book_picks",
  "discounts",
  "new_books",
  "exchange_rate",
  "announcements",
  "feedbacks",
]);

function makeDefaultTableMeta(gqlName) {
  return {
    gqlName,
    insertInput: `${gqlName}_insert_input`,
    setInput: `${gqlName}_set_input`,
    boolExp: `${gqlName}_bool_exp`,
  };
}

export const TABLE_MAP = {
  announcements: makeDefaultTableMeta("announcements"),
  book_picks: makeDefaultTableMeta("book_picks"),
  books: makeDefaultTableMeta("books"),
  books_on_home_page: makeDefaultTableMeta("books_on_home_page"),
  cart: makeDefaultTableMeta("cart"),
  coupons: makeDefaultTableMeta("coupons"),
  discounts: makeDefaultTableMeta("discounts"),
  exchange_rate: makeDefaultTableMeta("exchange_rate"),
  feedbacks: makeDefaultTableMeta("feedbacks"),
  inquiries: makeDefaultTableMeta("inquiries"),
  new_books: makeDefaultTableMeta("new_books"),
  order_coupons: makeDefaultTableMeta("order_coupons"),
  orders_in_progress: makeDefaultTableMeta("orders_in_progress"),
  user: makeDefaultTableMeta("app_users"),
  app_users: makeDefaultTableMeta("app_users"),
};

export function resolveCanonicalTable(rawTable) {
  const name = String(rawTable || "").trim();
  if (name === "app_users") return "user";
  return name;
}

const NUMERIC_COLUMNS = {
  books: new Set(["id", "price"]),
  cart: new Set(["price", "quantity"]),
  exchange_rate: new Set(["rate"]),
  feedbacks: new Set(["stars"]),
  inquiries: new Set(["notifications_admin", "notifications_user"]),
};

const SENSITIVE_COLUMNS = new Set(["password_hash"]);

function rootField(table, kind) {
  const meta = TABLE_MAP[table];
  const gqlName = meta?.gqlName || table;
  switch (kind) {
    case "select":
      return gqlName;
    case "select_aggregate":
      return `${gqlName}_aggregate`;
    case "insert":
      return `insert_${gqlName}`;
    case "insert_one":
      return `insert_${gqlName}_one`;
    case "update":
      return `update_${gqlName}`;
    case "delete":
      return `delete_${gqlName}`;
    default:
      throw new Error(`unknown root kind: ${kind}`);
  }
}

function castValue(table, col, value) {
  if (value === null || value === undefined) return null;
  if (NUMERIC_COLUMNS[table]?.has(col)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  return value;
}

const OP_ALIASES = {
  eq: "_eq",
  neq: "_neq",
  gt: "_gt",
  gte: "_gte",
  lt: "_lt",
  lte: "_lte",
  like: "_like",
  ilike: "_ilike",
  in: "_in",
  is: "_is_null",
  cs: "_contains",
  cd: "_contained_in",
};

function simpleToWhere(table, col, op, value) {
  const alias = OP_ALIASES[op] || "_eq";
  if (alias === "_is_null") {
    return { [col]: { _is_null: value === "null" || value === "true" } };
  }
  if (alias === "_in") {
    const list = value
      .replace(/^\(/, "")
      .replace(/\)$/, "")
      .split(",")
      .map((x) => castValue(table, col, x.trim()));
    return { [col]: { _in: list } };
  }
  return { [col]: { [alias]: castValue(table, col, value) } };
}

function parseNotFilter(table, col, restExpr) {
  const m =
    /^(eq|neq|gt|gte|lt|lte|like|ilike|in|is|cs|cd)\.(.+)$/.exec(restExpr);
  if (!m) return null;
  const op = m[1];
  const val = m[2];
  if (op === "is") {
    return { [col]: { _is_null: !(val === "null" || val === "true") } };
  }
  return { _not: simpleToWhere(table, col, op, val) };
}

function mergeColumnFilter(where, col, cond) {
  if (!where[col]) {
    where[col] = cond;
    return;
  }
  where[col] = { ...where[col], ...cond };
}

function parseOr(table, expr) {
  const inner = expr.trim().replace(/^\(/, "").replace(/\)$/, "");
  const parts = inner.split(",");
  const out = [];
  for (const part of parts) {
    const notMatch = /^([A-Za-z0-9_]+)\.not\.(.+)$/.exec(part.trim());
    if (notMatch) {
      if (SENSITIVE_COLUMNS.has(notMatch[1])) {
        const err = new Error("Sensitive column cannot be filtered");
        err.status = 403;
        throw err;
      }
      const negated = parseNotFilter(table, notMatch[1], notMatch[2]);
      if (negated) out.push(negated);
      continue;
    }
    const m =
      /^([A-Za-z0-9_]+)\.(eq|neq|gt|gte|lt|lte|like|ilike|in|is|cs|cd)\.(.+)$/.exec(
        part.trim(),
      );
    if (!m) continue;
    if (SENSITIVE_COLUMNS.has(m[1])) {
      const err = new Error("Sensitive column cannot be filtered");
      err.status = 403;
      throw err;
    }
    out.push(simpleToWhere(table, m[1], m[2], m[3]));
  }
  return out;
}

function buildWhere(table, searchParams) {
  const where = {};
  const notClauses = [];
  for (const [key, value] of searchParams.entries()) {
    if (
      key === "select" ||
      key === "order" ||
      key === "limit" ||
      key === "offset"
    ) {
      continue;
    }
    if (key === "or") {
      const or = parseOr(table, value);
      if (or.length) where._or = or;
      continue;
    }
    const baseCol = key.split("->")[0];
    if (SENSITIVE_COLUMNS.has(baseCol)) {
      const err = new Error(`Sensitive column ${baseCol} cannot be filtered`);
      err.status = 403;
      throw err;
    }
    if (value.startsWith("not.")) {
      const parsed = parseNotFilter(table, key, value.slice(4));
      if (parsed) {
        if (parsed._not) {
          notClauses.push(parsed);
        } else {
          const condKey = Object.keys(parsed)[0];
          mergeColumnFilter(where, condKey, parsed[condKey]);
        }
      }
      continue;
    }
    const opMatch =
      /^(eq|neq|gt|gte|lt|lte|like|ilike|in|is|cs|cd)\.(.+)$/.exec(value);
    if (!opMatch) continue;
    const cond = simpleToWhere(table, key, opMatch[1], opMatch[2]);
    mergeColumnFilter(where, key, cond[key]);
  }
  if (notClauses.length === 1) {
    where._not = notClauses[0]._not;
  } else if (notClauses.length > 1) {
    where._and = [...(where._and || []), ...notClauses];
  }
  return where;
}

function buildOrderBy(table, order) {
  if (!order) return null;
  const known = new Set(PUBLIC_COLUMNS[table] || []);
  const items = order
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean)
    .map((o) => {
      const [col, dir] = o.split(".");
      if (!known.has(col)) return null;
      return { [col]: (dir || "asc").toLowerCase() === "desc" ? "desc" : "asc" };
    })
    .filter(Boolean);
  return items.length > 0 ? items : null;
}

function resolveSelectColumns(table, select) {
  const all = PUBLIC_COLUMNS[table] || [];
  if (!select || select === "*") return [...all];
  const requested = select
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  for (const col of requested) {
    if (SENSITIVE_COLUMNS.has(col)) {
      const err = new Error(`Sensitive column ${col} cannot be selected`);
      err.status = 403;
      throw err;
    }
  }
  const known = new Set(all);
  return requested.filter((c) => known.has(c));
}

function sanitizeMutationObject(table, obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const known = new Set(PUBLIC_COLUMNS[table] || []);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_COLUMNS.has(k) || !known.has(k)) continue;
    if (table === "user" && k === "role") {
      out.role = Array.isArray(v)
        ? JSON.stringify(v)
        : typeof v === "string"
          ? v
          : JSON.stringify(["user"]);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function gqlLiteral(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "null";
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(gqlLiteral).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value).map(([k, v]) => {
      const key = /^[_A-Za-z][_0-9A-Za-z]*$/.test(k) ? k : JSON.stringify(k);
      return `${key}: ${gqlLiteral(v)}`;
    });
    return `{${entries.join(", ")}}`;
  }
  return "null";
}

function orderByLiteral(orderBy) {
  if (!orderBy || !orderBy.length) return "";
  const items = orderBy.map((o) => {
    const col = Object.keys(o)[0];
    const dir = o[col] === "desc" ? "desc" : "asc";
    return `{ ${col}: ${dir} }`;
  });
  return `[${items.join(", ")}]`;
}

function argClause(entries) {
  const parts = [];
  for (const [name, value] of entries) {
    if (value === null || value === undefined) continue;
    if (name === "where" && Object.keys(value).length === 0) continue;
    if (name === "order_by" && (!value || value.length === 0)) continue;
    if (name === "order_by") {
      parts.push(`order_by: ${orderByLiteral(value)}`);
      continue;
    }
    parts.push(`${name}: ${gqlLiteral(value)}`);
  }
  return parts.length ? `(${parts.join(", ")})` : "";
}

export function translatePostgrest({
  method = "GET",
  pathname = "",
  searchParams = new URLSearchParams(),
  body = null,
  limit = null,
  offset = null,
}) {
  const m = /^\/rest\/v1\/([A-Za-z0-9_]+)\/?$/.exec(pathname);
  if (!m) {
    const err = new Error(`unsupported path: ${pathname}`);
    err.status = 400;
    throw err;
  }
  const rawTable = decodeURIComponent(m[1]);
  const table = resolveCanonicalTable(rawTable);

  if (!PUBLIC_COLUMNS[table]) {
    const err = new Error(`table not found: ${rawTable}`);
    err.status = 404;
    throw err;
  }

  const methodUpper = method.toUpperCase();
  const select = searchParams.get("select");
  const where = buildWhere(table, searchParams);
  const orderBy = buildOrderBy(table, searchParams.get("order"));
  const limitRaw = limit !== null ? String(limit) : searchParams.get("limit");
  const offsetRaw =
    offset !== null ? String(offset) : searchParams.get("offset");
  const limitN = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : null;
  const offsetN =
    offsetRaw && /^\d+$/.test(offsetRaw) ? Number(offsetRaw) : null;
  const allCols = PUBLIC_COLUMNS[table];
  const aggregateRoot = rootField(table, "select_aggregate");

  if (methodUpper === "GET" || methodUpper === "HEAD") {
    const colList = resolveSelectColumns(table, select);
    const fields = colList.join(" ");
    const root = rootField(table, "select");
    const args = argClause([
      ["where", where],
      ["order_by", orderBy],
      ["limit", limitN],
      ["offset", offsetN],
    ]);
    const gql = `query { ${root}${args} { ${fields || "id"} } }`;
    return { gql, kind: "query", root, table, where, aggregateRoot };
  }

  if (methodUpper === "POST") {
    const rawObjects = Array.isArray(body)
      ? body
      : [body && typeof body === "object" ? body : {}];
    const objects = rawObjects.map((o) => sanitizeMutationObject(table, o));
    const root = rootField(table, "insert");
    const gql = `mutation { ${root}(objects: ${gqlLiteral(objects)}) { returning { ${allCols.join(" ")} } } }`;
    return { gql, kind: "insert", root, table, where, aggregateRoot };
  }

  if (methodUpper === "PATCH" || methodUpper === "PUT") {
    const set = sanitizeMutationObject(table, body);
    const root = rootField(table, "update");
    const gql = `mutation { ${root}(where: ${gqlLiteral(where)}, _set: ${gqlLiteral(set)}) { returning { ${allCols.join(" ")} } } }`;
    return { gql, kind: "update", root, table, where, aggregateRoot };
  }

  if (methodUpper === "DELETE") {
    const root = rootField(table, "delete");
    const gql = `mutation { ${root}(where: ${gqlLiteral(where)}) { returning { ${allCols.join(" ")} } } }`;
    return { gql, kind: "delete", root, table, where, aggregateRoot };
  }

  const err = new Error(`unsupported method: ${methodUpper}`);
  err.status = 405;
  throw err;
}

export async function hasuraGraphQL(env, gql, variables = undefined) {
  const { adminSecret, graphqlUrl } = resolveNhostConfig(env);
  if (!adminSecret) {
    const err = new Error("NHOST_ADMIN_SECRET is not configured");
    err.status = 503;
    throw err;
  }
  const res = await fetch(graphqlUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-hasura-admin-secret": adminSecret,
    },
    body: JSON.stringify(variables ? { query: gql, variables } : { query: gql }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || (Array.isArray(json.errors) && json.errors.length > 0)) {
    const message = json?.errors?.[0]?.message || `GraphQL error (${res.status})`;
    const err = new Error(message);
    err.graphqlErrors = json?.errors || [];
    const full = JSON.stringify(json?.errors || "");
    if (full.includes("duplicate key") || full.includes("23505")) {
      err.status = 409;
    } else if (!res.ok && res.status >= 400) {
      err.status = 502;
    } else {
      err.status = 400;
    }
    throw err;
  }
  return json.data;
}

export function extractRows(data, translated) {
  if (!data) return [];
  if (translated.kind === "query") {
    return Array.isArray(data[translated.root]) ? data[translated.root] : [];
  }
  const mutation = data[translated.root];
  return mutation && Array.isArray(mutation.returning)
    ? mutation.returning
    : [];
}

export async function computeWeakSha256Etag(text) {
  const bytes = new TextEncoder().encode(String(text ?? ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return `W/"${hex.slice(0, 32)}"`;
}

export function matchesIfNoneMatch(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const trimmed = String(ifNoneMatchHeader).trim();
  if (trimmed === "*") return true;
  const normalizeTag = (t) => t.trim().replace(/^W\//i, "");
  const expectedNorm = normalizeTag(etag);
  return trimmed.split(",").some((part) => {
    const candidate = part.trim();
    return candidate === etag || normalizeTag(candidate) === expectedNorm;
  });
}

function stripSensitiveRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => {
    if (!row || typeof row !== "object") return row;
    if (!Object.prototype.hasOwnProperty.call(row, "password_hash")) {
      return row;
    }
    const copy = { ...row };
    delete copy.password_hash;
    return copy;
  });
}

export async function fetchCount(env, table, where = {}) {
  const aggregateRoot = rootField(table, "select_aggregate");
  const whereArg = Object.keys(where).length
    ? `(where: ${gqlLiteral(where)})`
    : "";
  const gql = `query { ${aggregateRoot}${whereArg} { aggregate { count } } }`;
  const data = await hasuraGraphQL(env, gql);
  const count = data?.[aggregateRoot]?.aggregate?.count;
  return typeof count === "number" ? count : null;
}

function proxyJsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      ...extraHeaders,
    },
  });
}

export async function handleRestProxy(request, env = {}) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const pathname = url.pathname.replace(/^\/api\/rest\/v1\//, "/rest/v1/");

  let body = null;
  if (["POST", "PATCH", "PUT"].includes(method)) {
    body = await request.json().catch(() => ({}));
  }

  const rangeHeader = request.headers.get("range") || "";
  const rm = /(\d+)-(\d*)/.exec(rangeHeader);
  let limit = null;
  let offset = null;
  if (rm) {
    const from = parseInt(rm[1], 10);
    const to = rm[2] ? parseInt(rm[2], 10) : null;
    offset = from;
    limit = to === null ? null : to - from + 1;
  }
  const preferHeader = request.headers.get("prefer") || "";
  const wantCount = /count=exact/i.test(preferHeader);

  try {
    const translated = translatePostgrest({
      method,
      pathname,
      searchParams: url.searchParams,
      body,
      limit,
      offset,
    });

    let data;
    let totalCount = null;
    if ((method === "GET" || method === "HEAD") && wantCount) {
      const [rowsData, count] = await Promise.all([
        hasuraGraphQL(env, translated.gql),
        fetchCount(env, translated.table, translated.where),
      ]);
      data = rowsData;
      totalCount = count;
    } else {
      data = await hasuraGraphQL(env, translated.gql);
    }

    const rows = stripSensitiveRows(extractRows(data, translated));
    const headers = {};
    if (totalCount !== null) {
      const from = offset || 0;
      const to = from + Math.max(rows.length - 1, 0);
      headers["Content-Range"] = `${from}-${to}/${totalCount}`;
    }

    if (method === "GET" || method === "HEAD") {
      const isPublic = PUBLIC_CACHEABLE_TABLES.has(translated.table);
      const cacheControl = isPublic
        ? "public, max-age=60, s-maxage=300, stale-while-revalidate=1800"
        : "private, no-store";
      headers["Cache-Control"] = cacheControl;

      const bodyStr = JSON.stringify(rows);
      if (isPublic) {
        const etag = await computeWeakSha256Etag(bodyStr);
        headers["ETag"] = etag;
        const ifNoneMatch = request.headers.get("if-none-match");
        if (matchesIfNoneMatch(ifNoneMatch, etag)) {
          return new Response(null, {
            status: 304,
            headers: {
              "Cache-Control": cacheControl,
              ETag: etag,
            },
          });
        }
      }

      return new Response(method === "HEAD" ? null : bodyStr, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...headers,
        },
      });
    }

    return proxyJsonResponse(rows, method === "POST" ? 201 : 200, {
      "Cache-Control": "private, no-store",
      ...headers,
    });
  } catch (err) {
    const status = err.status || (err.graphqlErrors ? 400 : 500);
    return proxyJsonResponse(
      {
        error: err.message || "Internal server error",
        message: err.message || "Internal server error",
      },
      status,
    );
  }
}
