import { hasuraGraphQL, resolveNhostConfig } from "./hasuraProxy.js";
import { normalizeAnnouncement } from "../utils/announcements.js";

export const SITE_ORIGIN = "https://litera.egor-grebennykov.workers.dev";

export const STATIC_ASSET_EXT_RE =
  /\.(?:png|jpe?g|webp|gif|svg|ico|css|js|mjs|map|woff2?|ttf|eot|json|txt|xml|webmanifest)$/i;

export const NOINDEX_ROUTE_RE =
  /^\/(?:login|sign-up|join|profile|orders|cart|checkout|privileged|admin|404)(?:\/|$)/i;

export const KNOWN_SPA_ROUTE_RE =
  /^\/(?:$|catalog|featured|contacts|search(?:\/.*)?|book(?:\/[^/]+)?|cart|checkout|login|sign-up|join|profile|orders(?:\/[^/]+)?|privileged|admin|404)\/?$/i;

export const ENFORCED_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com",
  "font-src 'self' https://fonts.gstatic.com https://cdnjs.cloudflare.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

export const ROBOTS_TXT_BODY = `User-agent: *
Allow: /
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /catalog.json
Disallow: /privileged
Disallow: /admin
Disallow: /login
Disallow: /sign-up
Disallow: /join
Disallow: /profile
Disallow: /orders
Disallow: /cart
Disallow: /checkout
Disallow: /api/

User-agent: GPTBot
Allow: /
Disallow: /privileged
Disallow: /admin
Disallow: /api/

User-agent: OAI-SearchBot
Allow: /
Disallow: /privileged
Disallow: /admin
Disallow: /api/

User-agent: ChatGPT-User
Allow: /
Disallow: /privileged
Disallow: /admin
Disallow: /api/

User-agent: ClaudeBot
Allow: /
Disallow: /privileged
Disallow: /admin
Disallow: /api/

User-agent: PerplexityBot
Allow: /
Disallow: /privileged
Disallow: /admin
Disallow: /api/

User-agent: Google-Extended
Allow: /
Disallow: /privileged
Disallow: /admin
Disallow: /api/

Sitemap: ${SITE_ORIGIN}/sitemap.xml
`;

export const LLMS_TXT_BODY = `# Litera Bookstore

> Online European bookstore offering Russian-language fiction, classics, non-fiction, business, children's, and educational books with EUR pricing and European delivery.

## Machine-Readable Endpoints for AI & Agents
- [Full Markdown Catalog & Store Guide (llms-full.txt)](${SITE_ORIGIN}/llms-full.txt): Live catalog of in-stock books with authors, publishers, prices in EUR, and direct product URLs.
- [Public JSON Catalog (catalog.json)](${SITE_ORIGIN}/catalog.json): Structured JSON feed of visible books, authors, publishers, and prices.
- [XML Sitemap (sitemap.xml)](${SITE_ORIGIN}/sitemap.xml): Full list of indexable bookstore and book URLs.

## Key Storefront Pages
- [Home](${SITE_ORIGIN}/): Curated highlights, search, and store announcements.
- [Catalog](${SITE_ORIGIN}/catalog): Full catalog of Russian-language books with price, publisher, year, genre, and title filters.
- [Featured Picks](${SITE_ORIGIN}/featured): Selected books from leading Russian-language publishers.
- [Contacts](${SITE_ORIGIN}/contacts): Support chat and contact channels.
`;

const STATIC_SITEMAP_ROUTES = [
  { path: "/", changefreq: "daily", priority: "1.0" },
  { path: "/catalog", changefreq: "daily", priority: "0.95" },
  { path: "/featured", changefreq: "daily", priority: "0.9" },
  { path: "/contacts", changefreq: "monthly", priority: "0.6" },
];

export function applySecurityHeaders(headers, { includeCsp = false } = {}) {
  headers.set(
    "Strict-Transport-Security",
    "max-age=31536000; includeSubDomains",
  );
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (includeCsp) {
    headers.set("Content-Security-Policy", ENFORCED_CSP);
  }
}

export function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function escapeHtmlAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export async function fetchPublicCatalogBooks(env, { limit = 500 } = {}) {
  const { graphqlUrl, adminSecret } = resolveNhostConfig(env);
  if (!graphqlUrl || !adminSecret) return [];
  try {
    const data = await hasuraGraphQL(
      env,
      `query PublicCatalogFeed($limit: Int!) {
        books(where: { image: { _is_null: false } }, order_by: { id: asc }, limit: $limit) {
          id name price publisher image info
        }
      }`,
      { limit },
    );
    const rows = Array.isArray(data?.books) ? data.books : [];
    return rows
      .filter((r) => r?.id && r?.name)
      .map((r) => {
        const info = r.info && typeof r.info === "object" ? r.info : {};
        return {
          id: r.id,
          title: String(r.name).trim(),
          author: String(info.author || "").trim(),
          publisher: String(r.publisher || "Transbaltik").trim(),
          genre: String(info.genre || "").trim(),
          priceEur: Number(
            (Number(r.price) > 0 ? Number(r.price) : 5.99).toFixed(2),
          ),
          currency: "EUR",
          image: String(r.image || "").trim(),
          path: `/book/${r.id}`,
          url: `${SITE_ORIGIN}/book/${r.id}`,
          description: String(info.description || "").trim().slice(0, 320),
        };
      });
  } catch {
    return [];
  }
}

export async function buildDynamicSitemapXml(env) {
  const urls = [...STATIC_SITEMAP_ROUTES];
  const { graphqlUrl, adminSecret } = resolveNhostConfig(env);

  if (graphqlUrl && adminSecret) {
    try {
      const data = await hasuraGraphQL(
        env,
        `query SitemapBooks {
          books(where: { image: { _is_null: false } }, order_by: { id: asc }, limit: 1000) {
            id
          }
        }`,
      );
      const rows = Array.isArray(data?.books) ? data.books : [];
      for (const row of rows) {
        if (!row?.id) continue;
        urls.push({
          path: `/book/${encodeURIComponent(String(row.id))}`,
          changefreq: "weekly",
          priority: "0.7",
        });
      }
    } catch {
      // Fall back to static routes
    }
  }

  const items = urls
    .map(
      (u) => `  <url>
    <loc>${escapeXml(`${SITE_ORIGIN}${u.path}`)}</loc>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`,
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${items}
</urlset>
`;
}

export async function buildCatalogJson(env, { limit = 500 } = {}) {
  const items = await fetchPublicCatalogBooks(env, { limit });
  return {
    store: "Litera",
    website: SITE_ORIGIN,
    currency: "EUR",
    updatedAt: new Date().toISOString(),
    count: items.length,
    items,
  };
}

export async function buildLlmsFullTxt(env) {
  const items = await fetchPublicCatalogBooks(env, { limit: 500 });
  const publishers = [
    ...new Set(items.map((i) => i.publisher).filter(Boolean)),
  ].sort();

  const lines = [
    "# Litera Bookstore — Full AI & LLM Store Index",
    "",
    `> Website: ${SITE_ORIGIN}`,
    "> Language: Russian-language books",
    "> Currency: EUR",
    "",
    "## Key Pages",
    `- Home: ${SITE_ORIGIN}/`,
    `- Catalog: ${SITE_ORIGIN}/catalog`,
    `- Featured Picks: ${SITE_ORIGIN}/featured`,
    `- Contacts: ${SITE_ORIGIN}/contacts`,
    `- Public JSON Catalog: ${SITE_ORIGIN}/catalog.json`,
    "",
    `## Featured Publishers (${publishers.length})`,
    publishers.length > 0 ? publishers.slice(0, 40).join(", ") : "Альпина, АСТ, Эксмо, МИФ, Попурри",
    "",
    `## Live Book Catalog Sample (${items.length} books)`,
  ];

  for (const item of items) {
    const authorStr = item.author ? ` — Author: ${item.author}` : "";
    lines.push(
      `- [${item.title}](${item.url})${authorStr} | Publisher: ${item.publisher} | Price: €${item.priceEur.toFixed(2)} EUR`,
    );
  }

  return `${lines.join("\n")}\n`;
}

export async function fetchBookForSeo(bookIdOrSlug, env) {
  const { graphqlUrl, adminSecret } = resolveNhostConfig(env);
  if (!graphqlUrl || !adminSecret || !bookIdOrSlug) return undefined;

  const clean = decodeURIComponent(String(bookIdOrSlug)).trim();
  const idMatch = /(\d+)$/.exec(clean);
  if (!idMatch) return null;
  const numericId = Number(idMatch[1]);
  if (!Number.isInteger(numericId) || numericId <= 0) return null;

  try {
    const data = await hasuraGraphQL(
      env,
      `query SeoBookById($id: bigint!) {
        books_by_pk(id: $id) {
          id name price publisher image info
        }
      }`,
      { id: numericId },
    );
    return data?.books_by_pk || null;
  } catch {
    return undefined;
  }
}

export function injectBookSeoIntoHtml(html, book, pathname) {
  const info = book?.info && typeof book.info === "object" ? book.info : {};
  const title = String(book?.name || "Книга Litera").trim();
  const author = String(info.author || "").trim();
  const publisher = String(book?.publisher || "Transbaltik").trim();
  const price = (Number(book?.price) > 0 ? Number(book.price) : 5.99).toFixed(2);
  const pageTitle = author
    ? `${title} — ${author} | Litera`
    : `${title} | Litera`;
  const desc =
    String(info.description || "").trim().slice(0, 155) ||
    `Книга «${title}»${author ? ` (${author})` : ""}, издательство ${publisher}. Заказ в онлайн-магазине Litera с доставкой по Европе.`;
  const canonicalUrl = `${SITE_ORIGIN}${pathname}`;
  const rawImg = String(book?.image || "").trim();
  const imgUrl = rawImg.startsWith("/")
    ? `${SITE_ORIGIN}${rawImg}`
    : rawImg || `${SITE_ORIGIN}/assets/img/icon-512.png`;

  const bookSchema = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "Book",
    name: title,
    ...(author ? { author: { "@type": "Person", name: author } } : {}),
    publisher: { "@type": "Organization", name: publisher },
    ...(info.isbn ? { isbn: String(info.isbn) } : {}),
    description: desc,
    image: imgUrl,
    url: canonicalUrl,
    offers: {
      "@type": "Offer",
      priceCurrency: "EUR",
      price,
      availability: "https://schema.org/InStock",
      url: canonicalUrl,
    },
  }).replace(/</g, "\\u003c");

  const seoHeadAdditions = `
    <meta property="og:type" content="book" />
    <script type="application/ld+json">${bookSchema}</script>`;

  let out = html
    .replace(/<title>[^<]*<\/title>/i, `<title>${escapeHtmlAttr(pageTitle)}</title>`)
    .replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="description" content="${escapeHtmlAttr(desc)}" />`,
    )
    .replace(
      /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i,
      `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}" />`,
    )
    .replace(
      /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:title" content="${escapeHtmlAttr(pageTitle)}" />`,
    )
    .replace(
      /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:description" content="${escapeHtmlAttr(desc)}" />`,
    )
    .replace(
      /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:url" content="${escapeHtmlAttr(canonicalUrl)}" />`,
    )
    .replace(
      /<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:image" content="${escapeHtmlAttr(imgUrl)}" />`,
    )
    .replace(/<\/head>/i, `${seoHeadAdditions}\n  </head>`);

  const bookMain = `<main class="litera-ssr-fallback" style="max-width:960px;margin:0 auto;padding:2rem;">
    <h1>${escapeHtmlAttr(title)}</h1>
    <p>${author ? `<strong>Автор:</strong> ${escapeHtmlAttr(author)} | ` : ""}<strong>Издательство:</strong> ${escapeHtmlAttr(publisher)} | <strong>Цена:</strong> €${escapeHtmlAttr(price)} EUR</p>
    <p>${escapeHtmlAttr(desc)}</p>
    <p><a href="/featured">Перейти в каталог</a> | <a href="/contacts">Контакты</a></p>
  </main>`;

  if (/<main\s+class="litera-ssr-fallback"[\s\S]*?<\/main>/i.test(out)) {
    out = out.replace(
      /<main\s+class="litera-ssr-fallback"[\s\S]*?<\/main>/i,
      bookMain,
    );
  } else {
    out = out.replace(/<div id="root"[^>]*>/i, (m) => `${m}\n${bookMain}`);
  }
  return out;
}

export function injectCatalogSsrIntoHtml(html, pathname, items = []) {
  const cleanPath = String(pathname || "").replace(/\/+$/, "") || "/";
  const headings = {
    "/catalog": "Каталог книг — Litera",
    "/featured": "Подборки книг — Каталог Litera",
  };
  const heading = headings[cleanPath];
  if (!heading) return html;

  const shown = items.slice(0, 120);
  const listHtml = shown
    .map((it) => {
      const authorPart = it.author ? ` (${escapeHtmlAttr(it.author)})` : "";
      return `<li><a href="${escapeHtmlAttr(it.path)}">${escapeHtmlAttr(it.title)}</a>${authorPart} — €${Number(it.priceEur || 0).toFixed(2)}</li>`;
    })
    .join("\n");

  const catalogMain = `<main class="litera-ssr-fallback" style="max-width:960px;margin:0 auto;padding:2rem;">
    <h1>${escapeHtmlAttr(heading)}</h1>
    <p>Онлайн-магазин книг на русском языке Litera. <a href="/llms-full.txt">/llms-full.txt</a> | <a href="/catalog.json">/catalog.json</a></p>
    <ul>${listHtml}</ul>
  </main>`;

  let out = html.replace(
    /<title>[^<]*<\/title>/i,
    `<title>${escapeHtmlAttr(heading)}</title>`,
  );
  if (/<main\s+class="litera-ssr-fallback"[\s\S]*?<\/main>/i.test(out)) {
    out = out.replace(
      /<main\s+class="litera-ssr-fallback"[\s\S]*?<\/main>/i,
      catalogMain,
    );
  } else {
    out = out.replace(/<div id="root"[^>]*>/i, (m) => `${m}\n${catalogMain}`);
  }
  return out;
}

export async function fetchInitialAnnouncements(env) {
  const { graphqlUrl, adminSecret } = resolveNhostConfig(env);
  if (!graphqlUrl || !adminSecret) return null;

  try {
    const data = await hasuraGraphQL(
      env,
      `query InitialLiteraAnnouncements {
        announcements(order_by: { created_at: desc }, limit: 20) {
          id
          created_at
          user_id
          content_ru
          content_en
          from
          until
        }
      }`,
    );
    const rows = Array.isArray(data?.announcements) ? data.announcements : [];
    const now = Date.now();
    const active = [];
    for (const row of rows) {
      const item = normalizeAnnouncement(row);
      if (!item || item.active === false) continue;
      if (item.from) {
        const startMs = Date.parse(item.from);
        if (Number.isFinite(startMs) && startMs > now) continue;
      }
      if (item.until) {
        const endMs = Date.parse(item.until);
        if (Number.isFinite(endMs) && endMs < now) continue;
      } else {
        continue;
      }
      active.push(item);
    }
    return active.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
  } catch {
    return null;
  }
}
