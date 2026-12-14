const FACETS_TTL_MS = 5 * 60 * 1000;
const PAGE_TTL_MS = 2 * 60 * 1000;
const MAX_PAGE_CACHE_ENTRIES = 40;

let cachedFacets = null;
let facetsExpiry = 0;
let inflightFacets = null;

const pageCache = new Map();

export function buildCatalogSearchParams(filters = {}) {
  const params = new URLSearchParams();
  const q = String(filters?.q || "").trim();
  if (q) params.set("q", q);

  const minPrice = filters?.minPrice;
  if (minPrice !== null && minPrice !== undefined && String(minPrice).trim() !== "") {
    params.set("minPrice", String(minPrice).trim());
  }

  const maxPrice = filters?.maxPrice;
  if (maxPrice !== null && maxPrice !== undefined && String(maxPrice).trim() !== "") {
    params.set("maxPrice", String(maxPrice).trim());
  }

  if (Array.isArray(filters?.publishers)) {
    for (const pub of filters.publishers) {
      const clean = String(pub || "").trim();
      if (clean) params.append("publisher", clean);
    }
  }

  if (Array.isArray(filters?.genres)) {
    for (const genre of filters.genres) {
      const clean = String(genre || "").trim();
      if (clean) params.append("genre", clean);
    }
  }

  if (Array.isArray(filters?.years)) {
    for (const yr of filters.years) {
      const clean = String(yr ?? "").trim();
      if (clean) params.append("year", clean);
    }
  }

  const yearFrom = filters?.yearFrom;
  if (yearFrom !== null && yearFrom !== undefined && String(yearFrom).trim() !== "") {
    params.set("yearFrom", String(yearFrom).trim());
  }

  const yearTo = filters?.yearTo;
  if (yearTo !== null && yearTo !== undefined && String(yearTo).trim() !== "") {
    params.set("yearTo", String(yearTo).trim());
  }

  const sort = String(filters?.sort || "").trim();
  if (sort && sort !== "default") {
    params.set("sort", sort);
  }

  const page = Number(filters?.page);
  if (Number.isInteger(page) && page > 1) {
    params.set("page", String(page));
  }

  const pageSize = Number(filters?.pageSize);
  if (Number.isInteger(pageSize) && pageSize > 0 && pageSize !== 24) {
    params.set("pageSize", String(pageSize));
  }

  return params;
}

export function getCachedCatalogFacets() {
  if (cachedFacets && Date.now() < facetsExpiry) {
    return cachedFacets;
  }
  return cachedFacets;
}

export async function fetchCatalogFacets({ signal } = {}) {
  if (cachedFacets && Date.now() < facetsExpiry) {
    return cachedFacets;
  }

  if (!signal && inflightFacets) {
    return inflightFacets;
  }

  const reqPromise = fetch("/api/catalog/facets", {
    credentials: "same-origin",
    ...(signal ? { signal } : {}),
  }).then(async (res) => {
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const json = await res.json();
    cachedFacets = json;
    facetsExpiry = Date.now() + FACETS_TTL_MS;
    return json;
  });

  if (!signal) {
    inflightFacets = reqPromise.finally(() => {
      inflightFacets = null;
    });
    return inflightFacets;
  }

  return reqPromise;
}

export function getCachedCatalogPage(queryString = "") {
  const key = String(queryString || "").replace(/^\?/, "");
  const entry = pageCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    pageCache.delete(key);
    return null;
  }
  return entry.value;
}

export async function fetchCatalogBooks(filters = {}, { signal } = {}) {
  const params =
    filters instanceof URLSearchParams
      ? filters
      : buildCatalogSearchParams(filters);
  const qs = params.toString();
  const cached = getCachedCatalogPage(qs);
  if (cached) {
    return cached;
  }

  const url = qs ? `/api/catalog?${qs}` : "/api/catalog";
  const res = await fetch(url, {
    credentials: "same-origin",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();

  if (pageCache.size >= MAX_PAGE_CACHE_ENTRIES) {
    const oldestKey = pageCache.keys().next().value;
    if (oldestKey !== undefined) pageCache.delete(oldestKey);
  }
  pageCache.set(qs, {
    value: data,
    expiresAt: Date.now() + PAGE_TTL_MS,
  });

  return data;
}
