import decodeHtmlEntities from "../utils/decodeHtmlEntities.js";
import { hasuraGraphQL, resolveNhostConfig } from "./hasuraProxy.js";
import { isExternalAiDisabled } from "./piiRedaction.js";

const BOILERPLATE_RE = /доступно к заказу в каталоге Litera/i;
const AST_GENERIC_SEO_RE = /Аннотация,\s*характеристики,\s*фото обложки/i;
const SHOP_CLICHE_RE =
  /(?:доступно к заказу|быстрой доставкой|быстрая доставка|гарантия качества|гарантией качества|каталоге\s+litera|магазине\s+litera)/i;

const GEMINI_ANNOTATION_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
];

const inflightEnrich = new Map();

export function hasRealDescription(book) {
  const raw = decodeHtmlEntities(String(book?.info?.description || "")).trim();
  if (raw.length < 40) return false;
  if (/^https?:\/\//i.test(raw)) return false;
  if (BOILERPLATE_RE.test(raw)) return false;
  if (AST_GENERIC_SEO_RE.test(raw)) return false;
  return true;
}

export function extractAstAnnotationFromHtml(html) {
  if (!html || typeof html !== "string") return "";

  const blockMatch =
    /<h2[^>]*>\s*Аннотация\s*<\/h2>[\s\S]*?<div[^>]+class="[^"]*\btext\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(
      html,
    );
  if (!blockMatch?.[1]) return "";

  let raw = blockMatch[1]
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/<\/?(?:p|div|li|ul|ol)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  raw = decodeHtmlEntities(raw);
  const cleaned = raw
    .replace(/\r/g, "")
    .replace(/-\n([а-яёa-z])/gi, "$1")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (cleaned.length < 40 || AST_GENERIC_SEO_RE.test(cleaned)) {
    return "";
  }
  return cleaned;
}

async function fetchWithTimeout(url, timeoutMs = 3500) {
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "ru-RU,ru;q=0.9",
      },
      signal: controller ? controller.signal : undefined,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchOfficialAstAnnotation(book) {
  const publisher = String(book?.publisher || book?.info?.publisher || "").trim();
  const code = String(book?.info?.code || "").trim();
  if (!/аст/i.test(publisher) && !/^ASE\d+/i.test(code)) {
    return null;
  }

  const cleanIsbn = String(book?.info?.isbn || "")
    .replace(/[^0-9Xx]/g, "")
    .trim();
  const cleanName = decodeHtmlEntities(String(book?.name || book?.title || "")).trim();

  const queries = [];
  if (/^ASE\d+/i.test(code)) queries.push(code);
  if (cleanIsbn.length >= 10) queries.push(cleanIsbn);
  if (cleanName) queries.push(cleanName);

  const uniqueQueries = [...new Set(queries)];
  const numSuffix = (/(\d{4,})$/.exec(code) || [])[1] || "";

  for (const q of uniqueQueries) {
    try {
      const res = await fetchWithTimeout(
        `https://ast.ru/search/?q=${encodeURIComponent(q)}`,
        3500,
      );
      if (!res?.ok) continue;

      const html = await res.text();
      if (/\/book\//i.test(String(res.url || ""))) {
        const desc = extractAstAnnotationFromHtml(html);
        if (desc) return { description: desc, source: "ast.ru" };
        continue;
      }

      if (numSuffix) {
        const linkRe = new RegExp(
          `href="(\\/book\\/[a-z0-9-]+-${numSuffix}\\/?)"`,
          "i",
        );
        const linkMatch = linkRe.exec(html);
        if (linkMatch?.[1]) {
          const bookRes = await fetchWithTimeout(
            `https://ast.ru${linkMatch[1]}`,
            3500,
          );
          if (bookRes?.ok) {
            const bookHtml = await bookRes.text();
            const desc = extractAstAnnotationFromHtml(bookHtml);
            if (desc) return { description: desc, source: "ast.ru" };
          }
        }
      }
    } catch {
      // Ignore timeout / transient network errors and try next strategy
    }
  }

  return null;
}

function cleanGeneratedAnnotation(text, { truncated = false } = {}) {
  if (!text || typeof text !== "string") return "";
  let out = decodeHtmlEntities(text).replace(/\r/g, "").trim();
  out = out
    .replace(/^#{1,6}\s+[^\n]*\n+/gm, "")
    .replace(/^\*\*[^*\n]+:\*\*\s*[^\n]*\n+/gm, "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (truncated && !/[.!?»"]$/.test(out)) {
    const lastStop = Math.max(
      out.lastIndexOf("."),
      out.lastIndexOf("!"),
      out.lastIndexOf("?"),
    );
    if (lastStop >= 60) {
      out = out.slice(0, lastStop + 1).trim();
    }
  }

  if (out.length < 60 || SHOP_CLICHE_RE.test(out)) {
    return "";
  }
  return out;
}

export async function generateGeminiBookAnnotation(book, env = null) {
  if (isExternalAiDisabled(env)) return null;
  const apiKey = String(
    env?.GEMINI_API_KEY ||
      globalThis.process?.env?.GEMINI_API_KEY ||
      "",
  ).trim();
  if (!apiKey) return null;

  const info = book?.info && typeof book.info === "object" ? book.info : {};
  const title = decodeHtmlEntities(String(book?.name || book?.title || "")).trim();
  if (!title) return null;

  const metaLines = [`Название: ${title}`];
  if (info.author) metaLines.push(`Автор: ${decodeHtmlEntities(String(info.author)).trim()}`);
  const publisher = String(book?.publisher || info.publisher || "").trim();
  if (publisher) metaLines.push(`Издательство: ${publisher}`);
  if (info.series) metaLines.push(`Серия: ${decodeHtmlEntities(String(info.series)).trim()}`);
  if (info.genre) metaLines.push(`Жанр: ${decodeHtmlEntities(String(info.genre)).trim()}`);
  if (info.year) metaLines.push(`Год издания: ${String(info.year).trim()}`);
  if (info.pages) metaLines.push(`Страниц: ${String(info.pages).trim()}`);
  if (info.isbn) metaLines.push(`ISBN: ${String(info.isbn).trim()}`);

  const prompt = `Напиши содержательную, достоверную и живую издательскую аннотацию на русском языке (2 законченных абзаца, 300–550 символов) для карточки книги.
Строгие правила:
- Опирайся только на известное содержание книги и указанные метаданные; если сюжета мало, опиши тематику и целевую аудиторию по названию, серии и жанру, не отказывайся от ответа.
- Не выдумывай несуществующие факты, цитаты, тиражи и литературные премии.
- Без заголовков (#), меток «Жанр:» и жирного выделения (**).
- Запрещены магазинные клише («доступно к заказу», «быстрая доставка», «гарантия качества», упоминания магазина Litera, цены и наличия).

${metaLines.join("\n")}`;

  for (const model of GEMINI_ANNOTATION_MODELS) {
    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.35,
              maxOutputTokens: 2048,
            },
          }),
          signal: controller ? controller.signal : undefined,
        },
      );
      if (!res?.ok) continue;
      const json = await res.json().catch(() => null);
      const candidate = json?.candidates?.[0];
      const rawText = candidate?.content?.parts?.[0]?.text || "";
      const clean = cleanGeneratedAnnotation(rawText, {
        truncated: candidate?.finishReason === "MAX_TOKENS",
      });
      if (clean) {
        return { description: clean, source: "gemini" };
      }
    } catch {
      // Try fallback model
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return null;
}

export async function enrichBookDescription(
  book,
  env = null,
  { persist = true, awaitPersist = false, ctx = null } = {},
) {
  if (!book?.id || hasRealDescription(book)) {
    return book;
  }

  const key = String(book.id);
  if (inflightEnrich.has(key)) {
    return inflightEnrich.get(key);
  }

  const task = (async () => {
    const enriched =
      (await fetchOfficialAstAnnotation(book)) ||
      (await generateGeminiBookAnnotation(book, env));

    if (!enriched?.description) {
      return book;
    }

    const baseInfo =
      book.info && typeof book.info === "object" ? book.info : {};
    const updatedInfo = {
      ...baseInfo,
      description: enriched.description,
      description_source: enriched.source,
    };

    if (persist) {
      const cfg = resolveNhostConfig(env);
      if (cfg.graphqlUrl && cfg.adminSecret) {
        const numericId = Number(book.id);
        if (Number.isFinite(numericId) && numericId > 0) {
          const persistPromise = hasuraGraphQL(
            env,
            `mutation PersistBookDescription($id: bigint!, $info: json!) {
              update_books_by_pk(pk_columns: { id: $id }, _set: { info: $info }) {
                id
              }
            }`,
            { id: numericId, info: updatedInfo },
          ).catch(() => null);

          if (awaitPersist) {
            await persistPromise;
          } else if (typeof ctx?.waitUntil === "function") {
            ctx.waitUntil(persistPromise);
          }
        }
      }
    }

    return {
      ...book,
      info: updatedInfo,
    };
  })().finally(() => {
    inflightEnrich.delete(key);
  });

  inflightEnrich.set(key, task);
  return task;
}
