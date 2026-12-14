import decodeHtmlEntities from "./decodeHtmlEntities.js";
import { DEFAULT_RATE, getCachedExchangeRate } from "./getExchangeRate.js";
import { nhostGraphQL } from "./nhostClient.js";
import { restUrl } from "./restBase.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
const detailsCache = new Map();
const inflightDetails = new Map();

export default async function getBookDetails(idOrUrl) {
  if (!idOrUrl) return null;
  // Preserve exchange rate cache warm access
  getCachedExchangeRate() || DEFAULT_RATE;

  // Check if numeric ID or URL with ID (e.g. /book/123 or "123")
  const idMatch = String(idOrUrl).match(/(?:^|\/book\/)(\d+)(?:$|[?#])/);
  const bookId = idMatch ? idMatch[1] : null;
  const cleanName = String(idOrUrl).trim();
  const cacheKey = bookId || cleanName.toLowerCase();

  const cached = detailsCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }
  if (inflightDetails.has(cacheKey)) {
    return inflightDetails.get(cacheKey);
  }

  const promise = (async () => {
    try {
      let row = null;
      if (typeof window !== "undefined") {
        if (bookId) {
          const res = await fetch(
            `/api/book-details?id=${encodeURIComponent(bookId)}`,
            { credentials: "same-origin" },
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const payload = await res.json();
          row = payload?.product ?? null;
        } else {
          const res = await fetch(
            `${restUrl("books")}?select=id,name,price,publisher,image,info&name=ilike.${encodeURIComponent(`%${cleanName}%`)}&limit=1`,
            { credentials: "same-origin" },
          );
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const rows = await res.json();
          row = Array.isArray(rows) ? (rows[0] ?? null) : null;
        }
      } else if (bookId) {
        const data = await nhostGraphQL(
          `
            query GetBookById($id: bigint!) {
              books_by_pk(id: $id) {
                id
                name
                price
                publisher
                image
                info
              }
            }
          `,
          { id: Number(bookId) },
        );
        row = data?.books_by_pk ?? null;
      } else {
        const data = await nhostGraphQL(
          `
            query GetBookByName($pattern: String!) {
              books(where: { name: { _ilike: $pattern } }, limit: 1) {
                id
                name
                price
                publisher
                image
                info
              }
            }
          `,
          { pattern: `%${cleanName}%` },
        );
        row = data?.books?.[0] ?? null;
      }

      if (!row) return null;

    const info = row.info || {};
    const eurPrice = Number(row.price) > 0 ? Number(row.price) : 5.99;

    const title = decodeHtmlEntities(row.name || "");
    const author = info.author ? decodeHtmlEntities(info.author) : "";
    const publisher = row.publisher || "Transbaltik";
    const year = info.year ? String(info.year).trim() : "";
    const isbn = info.isbn ? String(info.isbn).trim() : "";
    const series = info.series ? decodeHtmlEntities(info.series) : "";
    const genre = info.genre ? decodeHtmlEntities(info.genre) : "";
    const code = info.code ? String(info.code).trim() : "";
    const pages = info.pages ? String(info.pages).trim() : "";
    const binding = info.binding ? decodeHtmlEntities(info.binding) : "";
    const format = info.format ? String(info.format).trim() : "";
    const age = info.age ? String(info.age).trim() : "";

    // Use database / enriched description; fall back to a concise factual summary if unavailable
    let description = info.description ? decodeHtmlEntities(info.description).trim() : "";
    if (!description || description.length < 15 || /^https?:\/\//i.test(description)) {
      const cleanPublisher = publisher.replace(/^Издательство\s+/i, "").trim();
      const authorPart = author ? ` (${author})` : "";
      const seriesPart = series ? ` — книга из серии «${series}»` : "";
      const pubPart = cleanPublisher ? ` от издательства ${cleanPublisher}` : "";
      const genrePart = genre ? ` (${genre})` : "";
      description = `«${title}»${authorPart}${seriesPart}${pubPart}${genrePart}.`;
    }

    const additionalProperties = [];
    if (author) additionalProperties.push({ name: "Автор", value: author });
    if (publisher) additionalProperties.push({ name: "Издательство", value: publisher });
    if (year) additionalProperties.push({ name: "Год издания", value: year });
    if (isbn) additionalProperties.push({ name: "ISBN", value: isbn });
    if (series) additionalProperties.push({ name: "Серия", value: series });
    if (genre) additionalProperties.push({ name: "Жанр", value: genre });
    if (pages) additionalProperties.push({ name: "Количество страниц", value: pages });
    if (binding) additionalProperties.push({ name: "Переплет", value: binding });
    if (format) additionalProperties.push({ name: "Формат", value: format });
    if (age) additionalProperties.push({ name: "Возраст", value: age });

      const result = {
        id: row.id,
        name: title,
        title,
        price: eurPrice,
        currency: "EUR",
        description,
        descriptionHtml: `<p>${description.replace(/\n\n+/g, "</p><p>").replace(/\n/g, "<br/>")}</p>`,
        mainImage: row.image ? { url: row.image } : null,
        images: row.image ? [{ url: row.image }] : [],
        image: row.image,
        publisher,
        author,
        year,
        isbn,
        code,
        series,
        genre,
        pages,
        binding,
        format,
        age,
        brand: { name: publisher },
        additionalProperties,
        url: `/book/${row.id}`,
        canonicalUrl: `/book/${row.id}`,
        availability: "InStock",
      };

      detailsCache.set(cacheKey, {
        value: result,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
      return result;
    } catch (err) {
      console.warn("getBookDetails error:", err.message);
      return null;
    } finally {
      inflightDetails.delete(cacheKey);
    }
  })();

  inflightDetails.set(cacheKey, promise);
  return promise;
}
