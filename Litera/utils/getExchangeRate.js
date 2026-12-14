import { nhostGraphQL } from "./nhostClient.js";
import { restUrl } from "./restBase.js";

// In-memory cache: avoids repeated Nhost fetches within the same session.
const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedRate = null;
let cacheExpiry = 0;
let inflight = null;

// Official default rate from https://www.transbaltik.ru/pricelists: КУРС EUR/RUB: 84.00
export const DEFAULT_RATE = 84.0;

export function getCachedExchangeRate() {
  return cachedRate || DEFAULT_RATE;
}

export function convertEurToRub(eur, rate = cachedRate || DEFAULT_RATE) {
  const num = Number(eur);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * (rate || DEFAULT_RATE));
}

export function convertRubToEur(rub, rate = cachedRate || DEFAULT_RATE) {
  const num = Number(rub);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num / (rate || DEFAULT_RATE)) * 100) / 100;
}

export default async function getExchangeRate() {
  if (cachedRate !== null && Date.now() < cacheExpiry) return cachedRate;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      // 1. Try querying exchange_rate (via same-origin proxy in browser, direct GraphQL in Node/Worker)
      let rate = NaN;
      if (typeof window !== "undefined") {
        const res = await fetch(
          `${restUrl("exchange_rate")}?select=rate&base_currency=eq.EUR&quote_currency=eq.RUB&limit=1`,
          { credentials: "same-origin" },
        );
        if (res.ok) {
          const rows = await res.json();
          rate = Number(Array.isArray(rows) ? rows?.[0]?.rate : NaN);
        }
      } else {
        const data = await nhostGraphQL(`
          query GetExchangeRate {
            exchange_rate(
              where: { base_currency: { _eq: "EUR" }, quote_currency: { _eq: "RUB" } }
              limit: 1
            ) {
              rate
            }
          }
        `);
        rate = Number(data?.exchange_rate?.[0]?.rate);
      }
      if (Number.isFinite(rate) && rate > 0) {
        cachedRate = rate;
        cacheExpiry = Date.now() + CACHE_TTL_MS;
        return rate;
      }
    } catch (error) {
      console.warn("Error fetching exchange rate from Nhost:", error.message);
    }

    // 2. Fallback to scraping transbaltik.ru directly only when running in Node / Worker
    if (typeof window === "undefined") {
      try {
        const res = await fetch("https://www.transbaltik.ru/pricelists");
        if (res.ok) {
          const html = await res.text();
          const match = html.match(/КУРС\s*EUR\/RUB:\s*([\d.,]+)/i);
          if (match && match[1]) {
            const parsed = Number(match[1].replace(",", "."));
            if (Number.isFinite(parsed) && parsed > 0) {
              cachedRate = parsed;
              cacheExpiry = Date.now() + CACHE_TTL_MS;
              return parsed;
            }
          }
        }
      } catch {
        // fallback below
      }
    }

    cachedRate = cachedRate || DEFAULT_RATE;
    return cachedRate;
  })().finally(() => {
    inflight = null;
  });

  return inflight;
}
