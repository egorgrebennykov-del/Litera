import { hasValidImageUrl } from "./enhancedImageUrl.js";
import { nhostGraphQL } from "./nhostClient.js";
import { restUrl } from "./restBase.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedSnapshot = null;
let cacheExpiry = 0;
let inflight = null;

export function getCachedDiscountSnapshot() {
  return cachedSnapshot;
}

export default async function getDiscountSnapshot() {
  if (cachedSnapshot !== null && Date.now() < cacheExpiry) {
    return cachedSnapshot;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      let rows = null;
      if (typeof window !== "undefined") {
        const res = await fetch(
          `${restUrl("books")}?select=id,name,price,publisher,image,info&image=not.is.null&limit=30`,
          { credentials: "same-origin" },
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        rows = await res.json();
      } else {
        const data = await nhostGraphQL(`
          query GetDiscountBooks {
            books(where: { image: { _is_null: false } }, limit: 30) {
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
      const discounts = [15, 20, 25, 30, 10];
      const products = (rows || [])
        .filter((b) => b && b.image && hasValidImageUrl(b.image))
        .map((b, idx) => {
          const discountPct = discounts[idx % discounts.length];
          const basePrice = Number(b.price) || 6.99;
          const discountedPrice = Math.round(basePrice * (1 - discountPct / 100) * 100) / 100;
          const originalPrice = Math.round(basePrice * 1.25 * 100) / 100;

          return {
            id: b.id,
            title: b.name,
            url: `/book/${b.id}`,
            image: b.image || null,
            price: discountedPrice,
            discountedPrice,
            originalPrice,
            discount: `${discountPct}%`,
            currency: "EUR",
            store: b.publisher || "Transbaltik",
            publisher: b.publisher || "Transbaltik",
            author: b.info?.author || "",
            price_rub: Math.round(discountedPrice * 84),
          };
        });

      const result = {
        updatedAt: new Date().toISOString(),
        products,
      };

      cachedSnapshot = result;
      cacheExpiry = Date.now() + CACHE_TTL_MS;
      return result;
    } catch (err) {
      console.warn("getDiscountSnapshot error:", err.message);
      return cachedSnapshot || { updatedAt: null, products: [] };
    }
  })().finally(() => {
    inflight = null;
  });

  return inflight;
}
