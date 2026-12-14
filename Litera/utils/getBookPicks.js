import { hasValidImageUrl } from "./enhancedImageUrl.js";
import { nhostGraphQL } from "./nhostClient.js";
import { restUrl } from "./restBase.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedPicks = null;
let cacheExpiry = 0;
let inflight = null;

export function getCachedBookPicks() {
  return cachedPicks;
}

export default async function getBookPicks() {
  if (cachedPicks !== null && Date.now() < cacheExpiry) {
    return cachedPicks;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      let rows = null;
      if (typeof window !== "undefined") {
        const res = await fetch(
          `${restUrl("books")}?select=id,name,price,publisher,image,info&image=not.is.null&order=id.asc&limit=30`,
          { credentials: "same-origin" },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        rows = await res.json();
      } else {
        const data = await nhostGraphQL(`
          query GetBookPicks {
            books(where: { image: { _is_null: false } }, order_by: { id: asc }, limit: 30) {
              id
              name
              price
              publisher
              image
              info
            }
          }
        `);
        rows = data?.books;
      }
      const result = (rows || [])
        .filter((b) => b && b.image && hasValidImageUrl(b.image))
        .map((b) => ({
          id: b.id,
          title: b.name,
          url: `/book/${b.id}`,
          image: b.image || null,
          price: Number(b.price) || 5.99,
          currency: "EUR",
          publisher: b.publisher || "Transbaltik",
          store: b.publisher || "Transbaltik",
          author: b.info?.author || "",
          price_rub: b.info?.price_rub || Math.round((Number(b.price) || 5.99) * 84),
        }));

      cachedPicks = result;
      cacheExpiry = Date.now() + CACHE_TTL_MS;
      return result;
    } catch (err) {
      console.warn("getBookPicks error:", err.message);
      return cachedPicks || [];
    }
  })().finally(() => {
    inflight = null;
  });

  return inflight;
}
