import { hasValidImageUrl } from "./enhancedImageUrl.js";
import { nhostGraphQL } from "./nhostClient.js";
import { restUrl } from "./restBase.js";

export const ALLOWED_HOMEPAGE_PUBLISHERS = [
  { key: "alpina", name: "Альпина", pattern: /альпин/i, ilikePattern: "%Альпин%" },
  { key: "ast", name: "АСТ", pattern: /(?:^|[^а-яёa-z0-9])аст(?:[^а-яёa-z0-9]|$)|издательство\s*аст/i, ilikePattern: "%АСТ%" },
  { key: "eksmo", name: "Эксмо", pattern: /эксмо/i, ilikePattern: "%Эксмо%" },
  { key: "mif", name: "МИФ", pattern: /(?:^|[^а-яёa-z0-9])миф(?:[^а-яёa-z0-9]|$)|манн[,\s]+иванов/i, ilikePattern: "%МИФ%" },
  { key: "popuri", name: "Попурри", pattern: /попурри/i, ilikePattern: "%Попурри%" },
];

export const HOMEPAGE_EXCLUDED_TITLE_RE =
  /(?:адвент|хочу\s+в\s+школу|раскраск|пропис|наклейк|рабоч[а-я]*\s+тетрад|\bтетрадь\b|тренаж[её]р|шпаргалк|решебник|\bегэ\b|\bогэ\b|обучающ[а-я]*\s+плакат|для\s+малышей|воспитани[а-я]*\s+ребенк|родител[яей]|блокнот|скетчбук|ежедневник|календар|карточк|пазл|поделк)/iu;

export const HOMEPAGE_LOW_QUALITY_IMAGE_RE =
  /(?:imagecache\/w1\d\d|w182-h300|\/w1[0-9]{2}\b)/i;

export const DEFAULT_HOMEPAGE_BOOKS = [
  {
    id: 35544,
    title: "Миссия выполнима. Технология счастливой жизни",
    url: "/book/35544",
    image: "/assets/img/home/home-3.webp",
    price: 12.90,
    currency: "EUR",
    publisher: "Альпина",
    author: "Радислав Гандапас",
    store: "Альпина",
  },
  {
    id: 8551,
    title: "Идиот",
    url: "/book/8551",
    image: "/assets/img/home/home-2.webp",
    price: 5.90,
    currency: "EUR",
    publisher: "АСТ",
    author: "Федор Достоевский",
    store: "АСТ",
  },
  {
    id: 4698,
    title: "Загадочное происшествие в Стайлзе",
    url: "/book/4698",
    image: "/assets/img/home/home-1.webp",
    price: 6.90,
    currency: "EUR",
    publisher: "Эксмо",
    author: "Агата Кристи",
    store: "Эксмо",
  },
  {
    id: 37993,
    title: "12 недель в году. Как за 12 недель сделать больше, чем другие успевают за 12 месяцев",
    url: "/book/37993",
    image: "/assets/img/home/home-4.webp",
    price: 11.79,
    currency: "EUR",
    publisher: "МИФ",
    author: "Брайан Моран, Майкл Леннингтон",
    store: "МИФ",
  },
  {
    id: 38666,
    title: "Богатый папа, бедный папа для подростков",
    url: "/book/38666",
    image: "/assets/img/home/home-5.webp",
    price: 6.19,
    currency: "EUR",
    publisher: "Попурри",
    author: "Роберт Кийосаки",
    store: "Попурри",
  },
];

export const CURATED_HOMEPAGE_BOOK_IDS = DEFAULT_HOMEPAGE_BOOKS.map((b) => b.id);

export function isSuitableHomepageBook(book) {
  if (!book || !book.image || !hasValidImageUrl(book.image)) return false;
  if (HOMEPAGE_LOW_QUALITY_IMAGE_RE.test(book.image)) return false;
  const title = String(book.title || book.name || "").trim();
  if (!title || HOMEPAGE_EXCLUDED_TITLE_RE.test(title)) return false;
  return true;
}

export function getPublisherCategory(publisherName, bookTitle = "") {
  const str = `${publisherName || ""} ${bookTitle || ""}`.toLowerCase();
  for (const pub of ALLOWED_HOMEPAGE_PUBLISHERS) {
    if (pub.pattern.test(str)) {
      return pub.name;
    }
  }
  return null;
}

export function formatDbBookForHomepage(row, publisherName) {
  const cat = publisherName || getPublisherCategory(row.publisher, row.name);
  return {
    id: row.id,
    title: row.name,
    url: `/book/${row.id}`,
    image: row.image,
    price: Number(row.price) || 5.99,
    currency: "EUR",
    publisher: cat || row.publisher || "",
    author: row.info?.author || "",
    store: cat || row.publisher || "",
  };
}

export function selectCuratedHomepageBooks(dbBooks = []) {
  const byId = new Map(dbBooks.map((b) => [Number(b.id), b]));
  const selected = [];

  for (const def of DEFAULT_HOMEPAGE_BOOKS) {
    const dbMatch = byId.get(Number(def.id));
    if (dbMatch && isSuitableHomepageBook(dbMatch)) {
      selected.push(formatDbBookForHomepage(dbMatch, def.publisher));
    } else {
      selected.push({ ...def });
    }
  }

  return selected;
}

const CACHE_TTL_MS = 5 * 60 * 1000;

let cachedBooks = null;
let cacheExpiry = 0;
let inflight = null;

export function getCachedHomepageBooks() {
  return cachedBooks || DEFAULT_HOMEPAGE_BOOKS;
}

export default async function getHomepageBooks() {
  if (cachedBooks !== null && Date.now() < cacheExpiry) {
    return cachedBooks;
  }
  if (inflight) return inflight;

  inflight = (async () => {
    const seenPublishers = new Set();
    const selected = [];

    try {
      // 1. Fetch from books_on_home_page table
      let list = null;
      if (typeof window !== "undefined") {
        const res = await fetch(`${restUrl("books_on_home_page")}?select=books&limit=1`, {
          credentials: "same-origin",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const rows = await res.json();
        list = Array.isArray(rows) ? rows?.[0]?.books : null;
      } else {
        const data = await nhostGraphQL(`
          query GetHomepageBooks {
            books_on_home_page(limit: 1) {
              books
            }
          }
        `);
        list = data?.books_on_home_page?.[0]?.books;
      }
      if (Array.isArray(list)) {
        for (const b of list) {
          if (!isSuitableHomepageBook(b)) continue;
          const cat = getPublisherCategory(b.publisher, b.title);
          if (cat && !seenPublishers.has(cat)) {
            seenPublishers.add(cat);
            selected.push({
              id: b.id,
              title: b.title,
              url: b.url || `/book/${b.id}`,
              image: b.image,
              price: Number(b.price) || 5.99,
              currency: "EUR",
              publisher: cat,
              store: cat,
              author: b.author || "",
            });
          }
        }
      }
    } catch (err) {
      console.warn("Could not load from books_on_home_page:", err);
    }

    // 2. Fill any missing target publishers from the curated high-res bestsellers first
    for (const def of DEFAULT_HOMEPAGE_BOOKS) {
      if (!seenPublishers.has(def.publisher)) {
        seenPublishers.add(def.publisher);
        selected.push({ ...def });
      }
    }

    // 3. Strictly sort according to target publisher sequence (Альпина, АСТ, Эксмо, МИФ, Попурри)
    const publisherOrder = ALLOWED_HOMEPAGE_PUBLISHERS.map((p) => p.name);
    selected.sort(
      (a, b) => publisherOrder.indexOf(a.publisher) - publisherOrder.indexOf(b.publisher),
    );

    const finalBooks = selected.slice(0, 5);
    if (finalBooks.length > 0) {
      cachedBooks = finalBooks;
      cacheExpiry = Date.now() + CACHE_TTL_MS;
      return finalBooks;
    }

    return cachedBooks || DEFAULT_HOMEPAGE_BOOKS;
  })().finally(() => {
    inflight = null;
  });

  return inflight;
}
