import decodeHtmlEntities from "./decodeHtmlEntities.js";
import {
  buildSearchBookPatterns,
  expandSearchTokenVariants,
  filterMeaningfulTokens,
  getRussianWordStem,
  nhostGraphQL,
  normalizeSearchText,
  tokenizeSearchQuery,
} from "./nhostClient.js";

export const tokenize = tokenizeSearchQuery;
export const getWordStem = getRussianWordStem;

const SHORT_RU_SUFFIX_RE =
  /^(?:а|я|у|ю|е|и|ы|о|ов|ев|ей|ам|ям|ом|ем|ах|ях|ой|ий|ый|ая|ое|ые|ие|ик|ок|енок|енк|ята|ят)?$/u;

function matchWordList(words, token) {
  if (!words.length || !token) return null;
  for (const w of words) {
    if (w === token) return "exact";
  }
  if (/^\d+$/.test(token)) {
    for (const w of words) {
      if (w.startsWith(token)) return "prefix";
    }
    return null;
  }
  if (token.length <= 3) {
    for (const w of words) {
      if (w.startsWith(token) && SHORT_RU_SUFFIX_RE.test(w.slice(token.length))) {
        return "inflection";
      }
    }
    return null;
  }
  const variants = expandSearchTokenVariants(token);
  for (const v of variants) {
    if (v !== token && v.length < 4) continue;
    for (const w of words) {
      if (w.startsWith(v)) {
        return v === token ? "prefix" : "stem";
      }
    }
  }
  return null;
}

function hasPhraseBoundary(words, phrase) {
  if (!words.length || !phrase) return false;
  return ` ${words.join(" ")} `.includes(` ${phrase} `);
}

export function isCoreWorkMatch(title, query) {
  const queryTokens = tokenize(query);
  if (!queryTokens.length) return false;
  const queryPhrase = queryTokens.join(" ");
  const titleTokens = tokenize(title);
  if (!titleTokens.length) return false;
  const titlePhrase = titleTokens.join(" ");

  if (titlePhrase === queryPhrase) return true;
  return ` ${titlePhrase} `.includes(` ${queryPhrase} `);
}

export function calculateRelevance(item, query) {
  const q = normalizeSearchText(query);
  if (!q) return 50;

  const rawQTokens = tokenize(q);
  if (!rawQTokens.length) return 50;

  const uniqueTokens = [...new Set(filterMeaningfulTokens(rawQTokens))];
  const phrase = rawQTokens.join(" ");
  const isProsePhrase = phrase.length >= 2 && !/^[\d\s]+$/.test(phrase);
  const compactQuery = q.replace(/[^a-z0-9]/g, "");

  const titleRaw = item?.title || item?.name || "";
  const authorRaw = item?.author || item?.info?.author || "";
  const seriesRaw = item?.series || item?.info?.series || "";
  const pubRaw = item?.publisher || "";
  const genreRaw = item?.genre || item?.info?.genre || "";
  const descRaw = item?.description || item?.info?.description || "";
  const codeRaw = `${item?.code || item?.info?.code || ""} ${item?.isbn || item?.info?.isbn || ""}`;

  const titleWords = tokenize(titleRaw);
  const authorWords = tokenize(authorRaw);
  const seriesWords = tokenize(seriesRaw);
  const pubWords = tokenize(pubRaw);
  const genreWords = tokenize(genreRaw);
  const descWords = tokenize(descRaw);
  const compactCode = normalizeSearchText(codeRaw).replace(/[^a-z0-9]/g, "");

  const titlePhrase = titleWords.join(" ");
  const codeHit =
    compactQuery.length >= 4 &&
    /\d{4,}/.test(compactQuery) &&
    compactCode.includes(compactQuery);

  let score = codeHit ? 140 : 0;

  if (isProsePhrase) {
    if (titlePhrase === phrase) score += 200;
    else if (titlePhrase.startsWith(`${phrase} `)) score += 140;
    else if (hasPhraseBoundary(titleWords, phrase)) score += 110;

    if (hasPhraseBoundary(authorWords, phrase)) score += 105;
    if (hasPhraseBoundary(seriesWords, phrase)) score += 85;
    if (hasPhraseBoundary(pubWords, phrase)) score += 80;
    if (hasPhraseBoundary(genreWords, phrase)) score += 70;
  }

  let matchedCount = 0;

  for (const token of uniqueTokens) {
    const mTitle = matchWordList(titleWords, token);
    const mAuthor = matchWordList(authorWords, token);
    const mSeries = matchWordList(seriesWords, token);
    const mPub = matchWordList(pubWords, token);
    const mGenre = matchWordList(genreWords, token);
    const mDesc = matchWordList(descWords, token);
    const mCode =
      /^\d+$/.test(token) && token.length >= 2 && compactCode.includes(token);

    let tokScore = 0;
    if (mTitle) tokScore += mTitle === "exact" ? 36 : 24;
    if (mAuthor) tokScore += mAuthor === "exact" ? 34 : 22;
    if (mSeries) tokScore += 16;
    if (mPub) tokScore += 14;
    if (mGenre) tokScore += 12;
    if (mCode) tokScore += 20;

    if (tokScore === 0 && mDesc) {
      tokScore += 6;
    }

    if (tokScore > 0) {
      matchedCount += 1;
      score += tokScore;
    }
  }

  const required =
    uniqueTokens.length <= 2
      ? uniqueTokens.length
      : Math.ceil(uniqueTokens.length * 0.67);

  if (!codeHit && (matchedCount === 0 || matchedCount < required)) {
    return 0;
  }

  if (uniqueTokens.length >= 2 && matchedCount === uniqueTokens.length) {
    score += 40;
  }

  return score;
}

function rankAndSort(books, query) {
  const scored = books.map((book) => ({
    book,
    rel: calculateRelevance(book, query),
  }));
  scored.sort((a, b) => {
    if (a.rel !== b.rel) return b.rel - a.rel;
    if (Boolean(a.book.image) !== Boolean(b.book.image)) {
      return a.book.image ? -1 : 1;
    }
    return (a.book.price || 0) - (b.book.price || 0);
  });
  return scored.map((entry) => entry.book);
}

function hasValidImageUrl(url) {
  if (!url || typeof url !== "string") return false;
  const str = url.trim();
  if (!str.startsWith("http://") && !str.startsWith("https://")) return false;
  if (str.length < 10) return false;
  const lower = str.toLowerCase();
  if (
    lower.includes(".html") ||
    lower.includes(".htm") ||
    lower.includes(".php") ||
    lower.includes("route=product") ||
    lower.includes("product_id=") ||
    lower.includes("go.ast.ru/")
  ) {
    return false;
  }
  return true;
}

function normalizeDbBook(row) {
  if (!row) return null;
  const info = row.info || {};
  const eurPrice = Number(row.price) > 0 ? Number(row.price) : 5.99;
  const validImage = hasValidImageUrl(row.image) ? row.image : null;

  return {
    id: row.id,
    title: decodeHtmlEntities(row.name || "Книга без названия"),
    price: eurPrice,
    currency: "EUR",
    url: `/book/${row.id}`,
    image: validImage,
    store: row.publisher || "Transbaltik",
    publisher: row.publisher || "Издательство",
    author: decodeHtmlEntities(info.author || ""),
    isbn: info.isbn || "",
    year: info.year || "",
    code: info.code || "",
    series: info.series || "",
    genre: info.genre || "",
    description: info.description || "",
    source: info.source || "https://www.transbaltik.ru/pricelists",
  };
}

export default async function searchBooks(searchBook, options = {}) {
  const query = (searchBook || "").trim();
  const onProgress = typeof options === "function" ? options : options.onProgress;

  try {
    let rows = [];
    if (typeof window !== "undefined") {
      const res = await fetch(
        `/api/search-books?q=${encodeURIComponent(query)}`,
        { credentials: "same-origin" },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      rows = Array.isArray(payload?.products) ? payload.products : [];
    } else if (query) {
      const { mainPatterns, extraPatterns } = buildSearchBookPatterns(query);
      if (mainPatterns.length > 0 || extraPatterns.length > 0) {
        const data = await nhostGraphQL(
          `
            query SearchBooksQuery($pats: String!, $extra: String!) {
              search_books(
                args: {
                  p_patterns_json: $pats
                  p_extra_patterns_json: $extra
                  p_require_image: true
                  p_limit: 150
                }
              ) {
                id
                name
                price
                publisher
                image
                info
              }
            }
          `,
          {
            pats: JSON.stringify(mainPatterns),
            extra: JSON.stringify(extraPatterns),
          },
        );
        rows = data?.search_books || [];
      } else {
        const data = await nhostGraphQL(`
          query DefaultBooksFallback {
            books(where: { image: { _is_null: false } }, order_by: { id: asc }, limit: 100) {
              id
              name
              price
              publisher
              image
              info
            }
          }
        `);
        rows = data?.books || [];
      }
    } else {
      const data = await nhostGraphQL(`
        query DefaultBooks {
          books(where: { image: { _is_null: false } }, order_by: { id: asc }, limit: 100) {
            id
            name
            price
            publisher
            image
            info
          }
        }
      `);
      rows = data?.books || [];
    }

    const normalized = rows
      .map((r) => normalizeDbBook(r))
      .filter((b) => b && Boolean(b.image))
      .filter((b) => !query || calculateRelevance(b, query) > 0);

    const sorted = rankAndSort(normalized, query);
    if (typeof onProgress === "function") {
      onProgress(sorted);
    }

    return sorted;
  } catch (err) {
    console.warn("searchBooks error:", err.message);
    return [];
  }
}
