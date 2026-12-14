import { hasValidImageUrl } from "./enhancedImageUrl.js";
import { nhostGraphQL } from "./nhostClient.js";
import { restUrl } from "./restBase.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedNewBooks = null;
let cacheExpiry = 0;
let inflight = null;

export function getCachedNewBooks() {
  return cachedNewBooks;
}

export default async function getNewBooks() {
  if (cachedNewBooks !== null && Date.now() < cacheExpiry) {
    return cachedNewBooks;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      let rows = [];
      if (typeof window !== "undefined") {
        const res = await fetch(
          `${restUrl("books")}?select=id,name,price,publisher,image,info,created_at&image=not.is.null&order=id.desc&limit=30`,
          { credentials: "same-origin" },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        rows = Array.isArray(json) ? json : [];
      } else {
        const data = await nhostGraphQL(`
          query GetNewBooks {
            books(where: { image: { _is_null: false } }, order_by: { id: desc }, limit: 30) {
              id
              name
              price
              publisher
              image
              info
              created_at
            }
          }
        `);
        rows = data?.books || [];
      }
      const products = rows
        .filter((b) => b && b.image && hasValidImageUrl(b.image))
        .map((b) => ({
          id: b.id,
          title: b.name,
          name: b.name,
          url: `/book/${b.id}`,
          image: b.image || null,
          price: Number(b.price) || 5.99,
          currency: "EUR",
          store: b.publisher || "Transbaltik",
          publisher: b.publisher || "Transbaltik",
          author: b.info?.author || "",
          year: b.info?.year || "",
          price_rub: b.info?.price_rub || Math.round((Number(b.price) || 5.99) * 84),
        }));

      const result = {
        updatedAt: rows[0]?.created_at || new Date().toISOString(),
        products,
      };

      cachedNewBooks = result;
      cacheExpiry = Date.now() + CACHE_TTL_MS;
      return result;
    } catch (err) {
      console.warn("getNewBooks error:", err.message);
      return cachedNewBooks || { updatedAt: null, products: [] };
    }
  })().finally(() => {
    inflight = null;
  });

  return inflight;
}
