import {
  computeWeakSha256Etag,
  hasuraGraphQL,
  matchesIfNoneMatch,
  resolveNhostConfig,
} from "./hasuraProxy.js";

const ALLOWED_SORTS = new Set([
  "default",
  "price_asc",
  "price_desc",
  "year_desc",
  "title_asc",
]);

const FACETS_TTL_MS = 5 * 60 * 1000;
const facetsCache = new Map();

export function clearCatalogFacetsCache() {
  facetsCache.clear();
}

function toSearchParams(input) {
  if (input instanceof URLSearchParams) return input;
  return new URLSearchParams(input || "");
}

function parseUniqueStringList(values, maxItems = 30) {
  const seen = new Set();
  const out = [];
  for (const raw of values) {
    const clean = String(raw ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function parseYearBound(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!/^\d{4}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1900 || num > 2035) return null;
  return num;
}

function parsePriceBound(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim().replace(",", ".");
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function parseClampedInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined) return fallback;
  const trimmed = String(raw).trim();
  if (!trimmed) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function parseCatalogQuery(searchParams) {
  const sp = toSearchParams(searchParams);
  const q = String(sp.get("q") || "")
    .trim()
    .slice(0, 160);

  const publishers = parseUniqueStringList(sp.getAll("publisher"), 30);
  const genres = parseUniqueStringList(sp.getAll("genre"), 30);

  const seenYears = new Set();
  const years = [];
  for (const rawYear of sp.getAll("year")) {
    const parsedYear = parseYearBound(rawYear);
    if (parsedYear === null || seenYears.has(parsedYear)) continue;
    seenYears.add(parsedYear);
    years.push(parsedYear);
    if (years.length >= 30) break;
  }

  const yearFrom = parseYearBound(sp.get("yearFrom"));
  const yearTo = parseYearBound(sp.get("yearTo"));
  const minPrice = parsePriceBound(sp.get("minPrice"));
  const maxPrice = parsePriceBound(sp.get("maxPrice"));

  const rawSort = String(sp.get("sort") || "").trim();
  const sort = ALLOWED_SORTS.has(rawSort) ? rawSort : "default";

  const page = parseClampedInt(sp.get("page"), 1, 1, 10000);
  const pageSize = parseClampedInt(sp.get("pageSize"), 24, 1, 60);

  return {
    q,
    publishers,
    genres,
    years,
    yearFrom,
    yearTo,
    minPrice,
    maxPrice,
    sort,
    page,
    pageSize,
  };
}

export function buildCatalogWhere(parsed = {}) {
  const clauses = [];

  if (parsed.q) {
    const normalized = String(parsed.q)
      .trim()
      .toLowerCase()
      .replace(/ё/g, "е");
    const tokens = normalized.split(/\s+/).filter(Boolean).slice(0, 6);
    for (const token of tokens) {
      const escaped = token.replace(/[\\%_]/g, "\\$&");
      clauses.push({ name_norm: { _ilike: `%${escaped}%` } });
    }
  }

  if (parsed.minPrice !== null && parsed.minPrice !== undefined) {
    clauses.push({ price: { _gte: parsed.minPrice } });
  }
  if (parsed.maxPrice !== null && parsed.maxPrice !== undefined) {
    clauses.push({ price: { _lte: parsed.maxPrice } });
  }

  if (Array.isArray(parsed.publishers) && parsed.publishers.length === 1) {
    clauses.push({ publisher: { _eq: parsed.publishers[0] } });
  } else if (Array.isArray(parsed.publishers) && parsed.publishers.length > 1) {
    clauses.push({ publisher: { _in: parsed.publishers } });
  }

  if (Array.isArray(parsed.genres) && parsed.genres.length === 1) {
    clauses.push({ genre: { _eq: parsed.genres[0] } });
  } else if (Array.isArray(parsed.genres) && parsed.genres.length > 1) {
    clauses.push({ genre: { _in: parsed.genres } });
  }

  if (Array.isArray(parsed.years) && parsed.years.length === 1) {
    clauses.push({ year: { _eq: parsed.years[0] } });
  } else if (Array.isArray(parsed.years) && parsed.years.length > 1) {
    clauses.push({ year: { _in: parsed.years } });
  }

  if (parsed.yearFrom !== null && parsed.yearFrom !== undefined) {
    clauses.push({ year: { _gte: parsed.yearFrom } });
  }
  if (parsed.yearTo !== null && parsed.yearTo !== undefined) {
    clauses.push({ year: { _lte: parsed.yearTo } });
  }

  return clauses.length > 0 ? { _and: clauses } : {};
}

export function buildCatalogOrderBy(sort = "default") {
  switch (sort) {
    case "price_asc":
      return [{ price: "asc" }, { id: "asc" }];
    case "price_desc":
      return [{ price: "desc" }, { id: "desc" }];
    case "year_desc":
      return [{ year: "desc_nulls_last" }, { id: "desc" }];
    case "title_asc":
      return [{ name: "asc" }, { id: "asc" }];
    case "default":
    default:
      return [{ id: "desc" }];
  }
}

export function normalizeCatalogBook(row) {
  const publisher = String(row?.publisher || "").trim() || "Transbaltik";
  const parsedPrice = Number(row?.price);
  const parsedYear =
    row?.year === null || row?.year === undefined || row?.year === ""
      ? null
      : Number(row.year);

  return {
    id: row?.id,
    title: String(row?.name || "").trim(),
    name: String(row?.name || "").trim(),
    url: `/book/${row?.id}`,
    image: row?.image || null,
    price: Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 0,
    currency: "EUR",
    publisher,
    store: publisher,
    author: String(row?.author || "").trim(),
    genre: String(row?.genre || "").trim(),
    year:
      Number.isInteger(parsedYear) && parsedYear >= 1900 && parsedYear <= 2035
        ? parsedYear
        : null,
    series: String(row?.series || "").trim(),
  };
}

export function shapeFacetsResponse(rows = []) {
  let totalBooks = 0;
  let minPrice = null;
  let maxPrice = null;
  const publishers = [];
  const genres = [];
  const years = [];

  for (const row of rows || []) {
    const type = row?.facet_type;
    const rawValue = row?.facet_value;
    const count = Number(row?.book_count) || 0;

    if (type === "price_min") {
      const val = Number(rawValue);
      if (Number.isFinite(val)) minPrice = val;
      if (count > totalBooks) totalBooks = count;
    } else if (type === "price_max") {
      const val = Number(rawValue);
      if (Number.isFinite(val)) maxPrice = val;
      if (count > totalBooks) totalBooks = count;
    } else if (type === "publisher" && rawValue) {
      publishers.push({ value: String(rawValue), count });
    } else if (type === "genre" && rawValue) {
      genres.push({ value: String(rawValue), count });
    } else if (type === "year" && rawValue !== null && rawValue !== undefined) {
      const yearNum = Number.parseInt(String(rawValue), 10);
      if (Number.isInteger(yearNum) && yearNum >= 1900 && yearNum <= 2035) {
        years.push({ value: yearNum, count });
      }
    }
  }

  publishers.sort(
    (a, b) => b.count - a.count || a.value.localeCompare(b.value, "ru"),
  );
  genres.sort(
    (a, b) => b.count - a.count || a.value.localeCompare(b.value, "ru"),
  );
  years.sort((a, b) => b.value - a.value);

  return {
    totalBooks,
    priceRange: {
      min: minPrice ?? 0,
      max: maxPrice ?? 0,
    },
    publishers,
    genres,
    years,
  };
}

function defaultJsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

async function cachedJsonResponse(request, payload, cacheControl) {
  const method = String(request?.method || "GET").toUpperCase();
  const bodyStr = JSON.stringify(payload);
  const etag = await computeWeakSha256Etag(bodyStr);
  const ifNoneMatch = request?.headers?.get?.("if-none-match") || "";
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        "Cache-Control": cacheControl,
        ETag: etag,
      },
    });
  }
  return new Response(method === "HEAD" ? null : bodyStr, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      ETag: etag,
    },
  });
}

async function getCatalogFacets(env) {
  const { graphqlUrl } = resolveNhostConfig(env);
  const cacheKey = graphqlUrl || "default";
  const cached = facetsCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }

  const data = await hasuraGraphQL(
    env,
    `query CatalogFacets {
      catalog_facets_view(limit: 5000) {
        facet_type
        facet_value
        book_count
      }
    }`,
  );
  const shaped = shapeFacetsResponse(data?.catalog_facets_view || []);
  facetsCache.set(cacheKey, {
    value: shaped,
    expiresAt: Date.now() + FACETS_TTL_MS,
  });
  return shaped;
}

export async function handleCatalogRoute(
  request,
  env,
  urlObj,
  jsonResponse = defaultJsonResponse,
) {
  const url = urlObj || new URL(request.url);
  const pathname = url.pathname;
  if (pathname !== "/api/catalog" && pathname !== "/api/catalog/facets") {
    return null;
  }

  const method = String(request?.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  try {
    if (pathname === "/api/catalog/facets") {
      const facets = await getCatalogFacets(env);
      return await cachedJsonResponse(
        request,
        facets,
        "public, max-age=300, stale-while-revalidate=600",
      );
    }

    const parsed = parseCatalogQuery(url.searchParams);
    const where = buildCatalogWhere(parsed);
    const orderBy = buildCatalogOrderBy(parsed.sort);
    const limit = parsed.pageSize;
    const offset = (parsed.page - 1) * parsed.pageSize;

    const data = await hasuraGraphQL(
      env,
      `query CatalogBooksPage(
        $where: catalog_books_view_bool_exp!
        $orderBy: [catalog_books_view_order_by!]!
        $limit: Int!
        $offset: Int!
      ) {
        catalog_books_view(
          where: $where
          order_by: $orderBy
          limit: $limit
          offset: $offset
        ) {
          id
          name
          price
          publisher
          image
          author
          genre
          year
          series
        }
        catalog_books_view_aggregate(where: $where) {
          aggregate {
            count
          }
        }
      }`,
      { where, orderBy, limit, offset },
    );

    const rows = Array.isArray(data?.catalog_books_view)
      ? data.catalog_books_view
      : [];
    const total = Number(
      data?.catalog_books_view_aggregate?.aggregate?.count ?? 0,
    );
    const totalPages = Math.max(1, Math.ceil(total / parsed.pageSize));

    const payload = {
      items: rows.map(normalizeCatalogBook),
      total,
      page: parsed.page,
      pageSize: parsed.pageSize,
      totalPages,
    };

    return await cachedJsonResponse(
      request,
      payload,
      "public, max-age=60, stale-while-revalidate=300",
    );
  } catch (err) {
    return jsonResponse(
      { error: "Failed to load catalog", message: err?.message || "Unknown error" },
      500,
    );
  }
}
