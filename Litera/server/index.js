import axios from "axios";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import https from "node:https";
import path from "node:path";
import process from "node:process";
import zlib from "node:zlib";

if (typeof process !== "undefined" && process?.env) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import dotenv from "dotenv";
import sharp from "sharp";
import { dedupeBooks } from "./dedupeBooks.js";
import { warmupImageModel } from "../utils/bookSimilarity.js";
import {
  processLiteraChat,
  filterInquiryMessageWithAI,
  translateLiteraDialog,
} from "./literaAssistantService.js";
import { sendEmailJsEmail } from "./emailJsService.js";
import { handleEmailSendRoute, handleEmailTestRoute } from "./emailRoutes.js";
import {
  handleRestProxy,
  hasuraGraphQL,
  computeWeakSha256Etag,
  matchesIfNoneMatch,
} from "./hasuraProxy.js";
import {
  authorizeRestRequest,
  getVerifiedSession,
  requirePrivilegedUser,
} from "./authGuard.js";
import { handleAuthRoute } from "./authRoutes.js";
import { handleOrderRoute } from "./orderRoutes.js";
import { handleSupportRoute } from "./supportRoutes.js";
import { handleCatalogRoute } from "./catalogRoutes.js";
import {
  extractPartHint,
  isYandexDiskUrl,
  resolveYandexDiskImageUrl,
} from "./yandexDiskImage.js";
import { enrichBookDescription } from "./bookDescriptionService.js";
import { isSameOriginRequest } from "./sameOrigin.js";
import { isExternalAiDisabled, redactPiiForExternalAi } from "./piiRedaction.js";
import { moderateReview } from "../utils/geminiModeration.js";
import { localRequestUrl, localWebRequest } from "./localRequest.js";
import {
  ROBOTS_TXT_BODY,
  LLMS_TXT_BODY,
  applySecurityHeaders,
  buildDynamicSitemapXml,
  buildLlmsFullTxt,
  buildCatalogJson,
} from "./seoAndSecurity.js";
import { setHttpAdapter } from "./httpClient.js";
import { syncTransbaltik } from "../scripts/syncTransbaltikBooks.js";
import { buildSearchBookPatterns } from "../utils/nhostClient.js";

const defaultHttpsAgent = new https.Agent({ rejectUnauthorized: false });
setHttpAdapter({
  get: (url, config = {}) =>
    axios.get(url, { httpsAgent: defaultHttpsAgent, ...config }),
  post: (url, payload, config = {}) =>
    axios.post(url, payload, { httpsAgent: defaultHttpsAgent, ...config }),
});

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.resolve(appDir, ".env") });

const ACTIONS = {
  "update-book-picks": {
    id: "update-book-picks",
    name: "Update Book Picks",
    workflowFile: "update-book-picks.yml",
    script: "updateBookPicks.js",
  },
  "update-home-books": {
    id: "update-home-books",
    name: "Update Homepage Books",
    workflowFile: "update-home-books.yml",
    script: "updateHomepageBooks.js",
  },
  "update-new-books": {
    id: "update-new-books",
    name: "Update New Books",
    workflowFile: "update-new-books.yml",
    script: "updateNewBooks.js",
  },
  "update-exchange-rate": {
    id: "update-exchange-rate",
    name: "Update Exchange Rate",
    workflowFile: "update-exchange-rate.yml",
    script: "updateExchangeRate.js",
  },
  "sync-transbaltik-books": {
    id: "sync-transbaltik-books",
    name: "Sync Transbaltik Books & Rate",
    workflowFile: "sync-transbaltik-books.yml",
    script: "syncTransbaltikBooks.js",
  },
  "update-discounts": {
    id: "update-discounts",
    name: "Update Discount Books",
    workflowFile: "update-discounts.yml",
    script: "updateDiscounts.js",
  },
};

const actionStatuses = {
  "sync-transbaltik-books": { status: "idle", lastRun: null, error: null, output: "" },
  "update-book-picks": { status: "idle", lastRun: null, error: null, output: "" },
  "update-home-books": { status: "idle", lastRun: null, error: null, output: "" },
  "update-new-books": { status: "idle", lastRun: null, error: null, output: "" },
  "update-exchange-rate": { status: "idle", lastRun: null, error: null, output: "" },
  "update-discounts": { status: "idle", lastRun: null, error: null, output: "" },
};
const PORT = Number(process.env.BOOK_COMPARE_PORT) || 3001;
const MAX_BODY_SIZE = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const IMAGE_CACHE_DIR = path.join(appDir, ".cache", "fast-enhanced-images");
const ALLOWED_IMAGE_HOSTS = new Set([
  "transbaltik.ru",
  "www.transbaltik.ru",
  "disk.yandex.ru",
  "disk.360.yandex.ru",
  "downloader.disk.yandex.ru",
  "cloud-api.yandex.net",
  "avatars.mds.yandex.net",
  "ast.ru",
  "go.ast.ru",
  "cdn.ast.ru",
  "cdn.eksmo.ru",
  "bubblefiles.storage.yandexcloud.net",
  "covers.openlibrary.org",
]);
const pendingImages = new Map();

function respond(res, status, payload, req = null, extraHeaders = {}) {
  const jsonStr = JSON.stringify(payload);
  const acceptEncoding = String(req?.headers?.["accept-encoding"] || "");
  if (acceptEncoding.includes("gzip") && jsonStr.length > 1024) {
    zlib.gzip(jsonStr, (err, compressed) => {
      if (!err && compressed) {
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Encoding": "gzip",
          Vary: "Accept-Encoding",
          ...extraHeaders,
        });
        res.end(compressed);
        return;
      }
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        ...extraHeaders,
      });
      res.end(jsonStr);
    });
    return;
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(jsonStr);
}

async function sendWebResponse(res, webRes, req = null) {
  const headerObj = {};
  for (const [k, v] of webRes.headers.entries()) {
    if (k.toLowerCase() === "set-cookie" || k.toLowerCase() === "content-length") {
      continue;
    }
    headerObj[k] = v;
  }
  const setCookies =
    typeof webRes.headers.getSetCookie === "function"
      ? webRes.headers.getSetCookie()
      : [];
  if (setCookies.length > 0) {
    headerObj["Set-Cookie"] = setCookies;
  } else {
    const singleCookie = webRes.headers.get("set-cookie");
    if (singleCookie) {
      headerObj["Set-Cookie"] = singleCookie;
    }
  }

  const status = webRes.status;
  if (status === 204 || status === 304 || req?.method === "HEAD") {
    res.writeHead(status, headerObj);
    res.end();
    return;
  }

  const buf = Buffer.from(await webRes.arrayBuffer());
  const contentType = String(webRes.headers.get("content-type") || "");
  const isCompressible =
    /^text\/|application\/(?:json|xml|javascript)|[+](?:json|xml)/i.test(
      contentType,
    );
  const acceptEncoding = String(req?.headers?.["accept-encoding"] || "");
  if (isCompressible && buf.length > 1024 && acceptEncoding.includes("gzip")) {
    zlib.gzip(buf, (err, compressed) => {
      if (!err && compressed) {
        headerObj["Content-Encoding"] = "gzip";
        const existingVary = String(headerObj.vary || headerObj.Vary || "");
        headerObj.Vary = existingVary
          ? `${existingVary}, Accept-Encoding`
          : "Accept-Encoding";
        res.writeHead(status, headerObj);
        res.end(compressed);
        return;
      }
      res.writeHead(status, headerObj);
      res.end(buf);
    });
    return;
  }

  res.writeHead(status, headerObj);
  res.end(buf);
}

async function readRawBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_SIZE) {
      throw new Error("Request body is too large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const raw = await readRawBody(req);
  if (!raw.length) return {};
  return JSON.parse(raw.toString("utf8"));
}

function makeLocalJsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function validImageUrl(value) {
  try {
    if (typeof value !== "string" || !value) return false;
    if (value.startsWith("/api/enhance-image?url=")) {
      const u = new URL(value, "http://localhost");
      const target = u.searchParams.get("url");
      return validImageUrl(target);
    }
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return (
      ALLOWED_IMAGE_HOSTS.has(host) ||
      host.endsWith(".downloader.disk.yandex.ru") ||
      host.endsWith(".storage.yandex.net")
    );
  } catch {
    return false;
  }
}

async function axiosFetchAdapter(apiUrl) {
  const res = await axios.get(apiUrl, {
    timeout: 8000,
    httpsAgent: defaultHttpsAgent,
    validateStatus: () => true,
  });
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    async json() {
      return res.data;
    },
  };
}

async function fetchSourceImage(sourceUrl, titleHint = "") {
  let currentUrl = sourceUrl;
  if (isYandexDiskUrl(currentUrl)) {
    const resolvedYandex = await resolveYandexDiskImageUrl(currentUrl, {
      titleHint,
      fetchImpl: axiosFetchAdapter,
    });
    if (resolvedYandex) {
      currentUrl = resolvedYandex;
    }
  }
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (!validImageUrl(currentUrl)) {
      throw new Error("Image redirect points to an unsupported host");
    }

    const response = await axios.get(currentUrl, {
      responseType: "arraybuffer",
      timeout: 15000,
      maxContentLength: MAX_IMAGE_BYTES,
      maxRedirects: 0,
      family: 4,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Connection: "close",
      },
      httpsAgent: new https.Agent({
        rejectUnauthorized: false,
        keepAlive: false,
      }),
      validateStatus: (status) => status >= 200 && status < 400,
    });

    if (response.status >= 300) {
      const location = response.headers.location;
      if (!location) throw new Error("Image redirect has no location");
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }

    const image = Buffer.from(response.data);
    if (!image.length || image.length > MAX_IMAGE_BYTES) {
      throw new Error("Image is empty or exceeds the size limit");
    }
    return image;
  }

  throw new Error("Image has too many redirects");
}

function resolveOriginalImageUrl(sourceUrl) {
  if (!sourceUrl) return "";
  let target = sourceUrl;
  if (target.startsWith("/api/enhance-image?url=")) {
    try {
      target =
        new URL(target, "http://localhost").searchParams.get("url") || target;
    } catch {
      // ignore
    }
  }
  return target;
}

async function getEnhancedImage(sourceUrl, titleHint = "") {
  const targetUrl = resolveOriginalImageUrl(sourceUrl);
  const partHint = extractPartHint(titleHint);
  const cacheKey = createHash("sha256")
    .update(`sharp-fast-v5:${targetUrl}:${partHint}`)
    .digest("hex");
  const cachePath = path.join(IMAGE_CACHE_DIR, `${cacheKey}.webp`);

  if (pendingImages.has(cacheKey)) return pendingImages.get(cacheKey);
  const task = (async () => {
    try {
      return await readFile(cachePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    const original = await fetchSourceImage(targetUrl, titleHint);
    const metadata = await sharp(original).metadata();
    let sharpPipeline = sharp(original, { limitInputPixels: 40000000 }).rotate();
    if (
      (metadata.width && metadata.width < 600) ||
      (metadata.height && metadata.height < 900)
    ) {
      sharpPipeline = sharpPipeline
        .resize({
          width: 800,
          height: 1200,
          fit: "inside",
          withoutEnlargement: false,
          kernel: sharp.kernel.lanczos3,
        })
        .sharpen({ sigma: 1.1, m1: 1.4, m2: 0.6 });
    }
    const enhanced = await sharpPipeline
      .modulate({ brightness: 1.02, saturation: 1.05 })
      .webp({ quality: 92, effort: 3 })
      .toBuffer();

    await mkdir(IMAGE_CACHE_DIR, { recursive: true });
    await writeFile(cachePath, enhanced);
    return enhanced;
  })();

  pendingImages.set(cacheKey, task);
  try {
    return await task;
  } finally {
    pendingImages.delete(cacheKey);
  }
}

async function handleEnhancedImage(req, res) {
  const reqUrl = new URL(req.url, "http://localhost");
  const sourceUrl = reqUrl.searchParams.get("url");
  const titleHint = reqUrl.searchParams.get("title") || "";
  if (!sourceUrl || !validImageUrl(sourceUrl)) {
    respond(res, 400, { error: "Unsupported image URL" }, req);
    return;
  }

  try {
    const image = await getEnhancedImage(sourceUrl, titleHint);
    res.writeHead(200, {
      "Content-Type": "image/webp",
      "Cache-Control": "public, max-age=31536000, immutable",
    });
    res.end(image);
  } catch (error) {
    console.warn(`Could not enhance image ${sourceUrl}: ${error.message}`);
    respond(res, 502, { error: "Could not load image" }, req);
  }
}

const server = createServer(async (req, res) => {
  const urlObj = new URL(req.url || "/", "http://127.0.0.1");
  const { pathname } = urlObj;
  const method = (req.method || "GET").toUpperCase();

  // Shared Catalog & Facets routes
  if (pathname === "/api/catalog" || pathname === "/api/catalog/facets") {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      const reqUrl = localRequestUrl(req);
      const webRes = await handleCatalogRoute(
        webReq,
        process.env,
        reqUrl,
        makeLocalJsonResponse,
      );
      if (webRes) {
        await sendWebResponse(res, webRes, req);
        return;
      }
    } catch (error) {
      respond(res, 400, { error: error.message }, req);
      return;
    }
  }

  // Shared PostgREST -> Hasura proxy with authGuard + ETag + 304
  if (
    pathname.startsWith("/rest/v1/") ||
    pathname.startsWith("/api/rest/v1/")
  ) {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      const authz = await authorizeRestRequest(webReq, process.env);
      if (authz.response) {
        await sendWebResponse(res, authz.response, req);
        return;
      }
      const restResponse = await handleRestProxy(
        authz.request || webReq,
        process.env,
      );
      await sendWebResponse(res, restResponse, req);
    } catch (error) {
      respond(res, 400, { error: error.message }, req);
    }
    return;
  }

  // Shared Auth & Admin Users routes
  if (pathname.startsWith("/api/auth/") || pathname === "/api/admin/users") {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      const reqUrl = localRequestUrl(req);
      const webRes = await handleAuthRoute(
        webReq,
        process.env,
        reqUrl,
        makeLocalJsonResponse,
      );
      if (webRes) {
        await sendWebResponse(res, webRes, req);
        return;
      }
    } catch (error) {
      respond(res, 400, { error: error.message }, req);
      return;
    }
  }

  // Shared Order creation & admin status routes
  if (pathname === "/api/orders" || pathname === "/api/admin/orders/status") {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      const reqUrl = localRequestUrl(req);
      const webRes = await handleOrderRoute(
        webReq,
        process.env,
        reqUrl,
        null,
        makeLocalJsonResponse,
      );
      if (webRes) {
        await sendWebResponse(res, webRes, req);
        return;
      }
    } catch (error) {
      respond(res, 400, { error: error.message }, req);
      return;
    }
  }

  // Shared Support Inquiry routes
  if (pathname.startsWith("/api/support/inquiry")) {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      const reqUrl = localRequestUrl(req);
      const webRes = await handleSupportRoute(
        webReq,
        process.env,
        reqUrl,
        makeLocalJsonResponse,
      );
      if (webRes) {
        await sendWebResponse(res, webRes, req);
        return;
      }
    } catch (error) {
      respond(res, 400, { error: error.message }, req);
      return;
    }
  }

  // Shared Transactional Email routes
  if (
    method === "POST" &&
    (pathname === "/api/email/send" || pathname === "/api/email/test")
  ) {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      const webRes =
        pathname === "/api/email/test"
          ? await handleEmailTestRoute(webReq, process.env, makeLocalJsonResponse)
          : await handleEmailSendRoute(
              webReq,
              process.env,
              makeLocalJsonResponse,
            );
      await sendWebResponse(res, webRes, req);
    } catch (error) {
      respond(res, 400, { error: error.message }, req);
    }
    return;
  }

  // SEO & AI Discovery endpoints
  if ((method === "GET" || method === "HEAD") && pathname === "/robots.txt") {
    const headers = new Headers({
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    });
    applySecurityHeaders(headers);
    await sendWebResponse(
      res,
      new Response(method === "HEAD" ? null : ROBOTS_TXT_BODY, {
        status: 200,
        headers,
      }),
      req,
    );
    return;
  }

  if ((method === "GET" || method === "HEAD") && pathname === "/llms.txt") {
    const headers = new Headers({
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    });
    applySecurityHeaders(headers);
    await sendWebResponse(
      res,
      new Response(method === "HEAD" ? null : LLMS_TXT_BODY, {
        status: 200,
        headers,
      }),
      req,
    );
    return;
  }

  if ((method === "GET" || method === "HEAD") && pathname === "/llms-full.txt") {
    const md = await buildLlmsFullTxt(process.env);
    const headers = new Headers({
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": "public, max-age=1800, stale-while-revalidate=86400",
    });
    applySecurityHeaders(headers);
    await sendWebResponse(
      res,
      new Response(method === "HEAD" ? null : md, { status: 200, headers }),
      req,
    );
    return;
  }

  if ((method === "GET" || method === "HEAD") && pathname === "/catalog.json") {
    const payload = JSON.stringify(await buildCatalogJson(process.env));
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=1800, stale-while-revalidate=86400",
    });
    applySecurityHeaders(headers);
    await sendWebResponse(
      res,
      new Response(method === "HEAD" ? null : payload, { status: 200, headers }),
      req,
    );
    return;
  }

  if ((method === "GET" || method === "HEAD") && pathname === "/sitemap.xml") {
    const xml = await buildDynamicSitemapXml(process.env);
    const headers = new Headers({
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
    });
    applySecurityHeaders(headers);
    await sendWebResponse(
      res,
      new Response(method === "HEAD" ? null : xml, { status: 200, headers }),
      req,
    );
    return;
  }

  if (method === "GET" && pathname === "/api/enhance-image") {
    await handleEnhancedImage(req, res);
    return;
  }

  if (method === "GET" && pathname === "/api/catalog-status") {
    try {
      const statusFile = path.resolve(appDir, "public", "catalog-status.json");
      const content = await readFile(statusFile, "utf8");
      respond(res, 200, JSON.parse(content), req);
    } catch {
      respond(
        res,
        200,
        {
          latest_catalog_update: "2026-10-30 16:44:35",
          total_catalogs: 210,
        },
        req,
      );
    }
    return;
  }

  if (method === "POST" && pathname === "/api/sync-transbaltik") {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      if (!isSameOriginRequest(webReq)) {
        respond(res, 403, { error: "Forbidden: cross-origin request" }, req);
        return;
      }
      const auth = await requirePrivilegedUser(webReq, process.env);
      if (auth.response) {
        await sendWebResponse(res, auth.response, req);
        return;
      }
      const result = await syncTransbaltik();
      respond(res, 200, { success: true, ...result }, req);
    } catch (err) {
      console.warn("Manual sync-transbaltik error:", err.message);
      respond(res, 500, { error: err.message }, req);
    }
    return;
  }

  if (method === "GET" && pathname === "/api/search-books") {
    const q = urlObj.searchParams.get("q") ?? "";
    try {
      let rows = [];
      if (q.trim()) {
        const { mainPatterns, extraPatterns } = buildSearchBookPatterns(q);
        const data = await hasuraGraphQL(
          process.env,
          `query ServerSearchBooks($pats: String!, $extra: String!) {
            search_books(
              args: {
                p_patterns_json: $pats
                p_extra_patterns_json: $extra
                p_require_image: true
                p_limit: 150
              }
            ) {
              id name price publisher image info
            }
          }`,
          {
            pats: JSON.stringify(mainPatterns),
            extra: JSON.stringify(extraPatterns),
          },
        );
        rows = data?.search_books || [];
      } else {
        const data = await hasuraGraphQL(
          process.env,
          `query ServerListBooks {
            books(where: { image: { _is_null: false } }, order_by: { id: asc }, limit: 100) {
              id name price publisher image info
            }
          }`,
        );
        rows = data?.books || [];
      }

      const payload = { products: rows };
      const bodyStr = JSON.stringify(payload);
      const etag = await computeWeakSha256Etag(bodyStr);
      const cacheControl =
        "public, max-age=60, s-maxage=300, stale-while-revalidate=1800";
      if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
        res.writeHead(304, { "Cache-Control": cacheControl, ETag: etag });
        res.end();
        return;
      }
      respond(res, 200, payload, req, {
        "Cache-Control": cacheControl,
        ETag: etag,
      });
    } catch (error) {
      respond(res, 500, { error: error.message }, req);
    }
    return;
  }

  if (method === "GET" && pathname === "/api/book-details") {
    const id = urlObj.searchParams.get("id");
    try {
      let product = null;
      if (id && /^\d+$/.test(String(id).trim())) {
        const data = await hasuraGraphQL(
          process.env,
          `query ServerBookDetails($id: bigint!) {
            books_by_pk(id: $id) {
              id name price publisher image info
            }
          }`,
          { id: Number(id) },
        );
        product = data?.books_by_pk || null;
      } else if (!id) {
        const data = await hasuraGraphQL(
          process.env,
          `query ServerFirstBook {
            books(limit: 1) {
              id name price publisher image info
            }
          }`,
        );
        product = data?.books?.[0] || null;
      }

      if (product) {
        product = await enrichBookDescription(product, process.env, {
          persist: true,
        });
      }

      const payload = { product };
      const bodyStr = JSON.stringify(payload);
      const etag = await computeWeakSha256Etag(bodyStr);
      const cacheControl =
        "public, max-age=60, s-maxage=300, stale-while-revalidate=1800";
      if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
        res.writeHead(304, { "Cache-Control": cacheControl, ETag: etag });
        res.end();
        return;
      }
      respond(res, 200, payload, req, {
        "Cache-Control": cacheControl,
        ETag: etag,
      });
    } catch (error) {
      respond(res, 500, { error: error.message }, req);
    }
    return;
  }

  if (method === "GET" && pathname === "/health") {
    respond(res, 200, { ok: true, store: "Litera" }, req);
    return;
  }

  if (method === "POST" && pathname === "/api/moderate-feedback") {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      if (!isSameOriginRequest(webReq)) {
        respond(res, 403, { error: "Forbidden: cross-origin request" }, req);
        return;
      }
      const session = await getVerifiedSession(webReq, process.env);
      if (!session) {
        respond(res, 401, { error: "Authentication required" }, req);
        return;
      }
      const body = await webReq.json().catch(() => null);
      const rawText = typeof body?.text === "string" ? body.text.trim().slice(0, 4000) : "";
      const safeText = isExternalAiDisabled(process.env)
        ? rawText
        : redactPiiForExternalAi(rawText);
      const result = await moderateReview(safeText, process.env);
      respond(res, 200, result, req);
    } catch (error) {
      respond(res, 500, { error: error.message }, req);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/warmup") {
    try {
      await warmupImageModel();
      respond(res, 200, { ready: true }, req);
    } catch (error) {
      console.error("Image model warmup failed:", error.message);
      respond(res, 503, { error: "Image model is unavailable" }, req);
    }
    return;
  }

  if (method === "GET" && pathname === "/api/actions-status") {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      const auth = await requirePrivilegedUser(webReq, process.env);
      if (auth.response) {
        await sendWebResponse(res, auth.response, req);
        return;
      }
      respond(res, 200, { actions: actionStatuses }, req);
    } catch (error) {
      respond(res, 400, { error: error.message }, req);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/run-action") {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      if (!isSameOriginRequest(webReq)) {
        respond(res, 403, { error: "Forbidden: cross-origin request" }, req);
        return;
      }
      const auth = await requirePrivilegedUser(webReq, process.env);
      if (auth.response) {
        await sendWebResponse(res, auth.response, req);
        return;
      }

      const body = await webReq.json().catch(() => ({}));
      const actionId = body.actionId;
      const action = ACTIONS[actionId];
      if (!action) {
        respond(res, 400, { error: `Unknown action: ${actionId}` }, req);
        return;
      }
      if (actionStatuses[actionId]?.status === "running") {
        respond(res, 409, { error: "Action is already running" }, req);
        return;
      }

      const githubToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
      if (githubToken && !body.forceLocal) {
        try {
          await axios.post(
            `https://api.github.com/repos/egorgrebennykov-del/KazBook/actions/workflows/${action.workflowFile}/dispatches`,
            { ref: "main" },
            {
              headers: {
                Authorization: `Bearer ${githubToken}`,
                Accept: "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "Litera-App",
              },
            },
          );
          actionStatuses[actionId] = {
            status: "success",
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            lastRun: new Date().toISOString(),
            method: "github",
            output: `[${new Date().toLocaleTimeString()}] Successfully dispatched workflow ${action.workflowFile} to GitHub Actions!`,
          };
          respond(
            res,
            200,
            {
              success: true,
              method: "github",
              message: `Dispatched ${action.name} to GitHub Actions`,
            },
            req,
          );
          return;
        } catch (ghErr) {
          console.warn(
            "GitHub Actions dispatch failed, running locally:",
            ghErr?.response?.data || ghErr.message,
          );
        }
      }

      const scriptPath = path.resolve(appDir, ".github", action.script);
      actionStatuses[actionId] = {
        status: "running",
        startedAt: new Date().toISOString(),
        lastRun: new Date().toISOString(),
        method: "local",
        output: `[${new Date().toLocaleTimeString()}] Starting ${action.name} (${action.script})...\n`,
        error: null,
      };

      const child = spawn(process.execPath, [scriptPath], {
        cwd: path.resolve(appDir, ".github"),
        env: {
          ...process.env,
          NODE_TLS_REJECT_UNAUTHORIZED: "0",
        },
      });

      child.stdout.on("data", (chunk) => {
        const text = chunk.toString();
        const current = actionStatuses[actionId].output || "";
        actionStatuses[actionId].output = (current + text).slice(-30000);
      });

      child.stderr.on("data", (chunk) => {
        const text = chunk.toString();
        const current = actionStatuses[actionId].output || "";
        actionStatuses[actionId].output = (current + text).slice(-30000);
      });

      child.on("close", (code) => {
        const finishedAt = new Date().toISOString();
        actionStatuses[actionId].finishedAt = finishedAt;
        if (code === 0) {
          actionStatuses[actionId].status = "success";
          actionStatuses[actionId].output +=
            `\n[${new Date().toLocaleTimeString()}] ${action.name} completed successfully (exit code 0).\n`;
        } else {
          actionStatuses[actionId].status = "error";
          actionStatuses[actionId].error = `Exited with code ${code}`;
          actionStatuses[actionId].output +=
            `\n[${new Date().toLocaleTimeString()}] Error: ${action.name} exited with code ${code}.\n`;
        }
      });

      child.on("error", (err) => {
        actionStatuses[actionId].status = "error";
        actionStatuses[actionId].finishedAt = new Date().toISOString();
        actionStatuses[actionId].error = err.message;
        actionStatuses[actionId].output +=
          `\n[${new Date().toLocaleTimeString()}] Process error: ${err.message}\n`;
      });

      respond(
        res,
        200,
        {
          success: true,
          method: "local",
          status: "running",
          message: `Action ${action.name} started`,
        },
        req,
      );
    } catch (err) {
      console.error("Failed to run action:", err);
      respond(res, 500, { error: err.message }, req);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/litera-chat") {
    try {
      const body = await readJson(req);
      const isSse = req.headers.accept?.includes("text/event-stream");

      if (isSse) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });

        const onStatus = (status) => {
          res.write(`data: ${JSON.stringify({ type: "status", status })}\n\n`);
        };

        const result = await processLiteraChat({ ...body, onStatus });
        res.write(`data: ${JSON.stringify({ type: "result", ...result })}\n\n`);
        res.end();
        return;
      }

      const result = await processLiteraChat(body);
      respond(res, 200, result, req);
    } catch (err) {
      console.error("Failed to process Litera chat:", err);
      respond(
        res,
        500,
        {
          error: "Litera assistant failed to respond",
          message: err.message,
        },
        req,
      );
    }
    return;
  }

  if (method === "POST" && pathname === "/api/send-inquiry-email") {
    try {
      const webReq = await localWebRequest(req, readRawBody);
      if (!isSameOriginRequest(webReq)) {
        respond(res, 403, { error: "Forbidden: cross-origin request" }, req);
        return;
      }
      const auth = await requirePrivilegedUser(webReq, process.env);
      if (auth.response) {
        await sendWebResponse(res, auth.response, req);
        return;
      }
      const body = await webReq.json().catch(() => ({}));
      const { to, userName, subject, text, adminName } = body || {};
      if (!to || !text) {
        respond(res, 400, { error: "Missing required fields: to, text" }, req);
        return;
      }
      const result = await sendEmailJsEmail({
        to,
        template: "inquiry_reply",
        data: { userName, adminName, subject, text, language: "ru" },
        env: process.env,
      });
      if (!result.success) {
        respond(
          res,
          result.statusCode || 502,
          { error: result.error || "Failed to send inquiry email" },
          req,
        );
        return;
      }
      respond(res, 200, { success: true, result }, req);
    } catch (err) {
      console.error("Failed to send inquiry email:", err);
      respond(
        res,
        500,
        {
          error: "Failed to send inquiry email",
          message: err.message,
        },
        req,
      );
    }
    return;
  }

  if (method === "POST" && pathname === "/api/litera-translate") {
    try {
      const body = await readJson(req);
      const result = await translateLiteraDialog({
        messages: body?.messages,
        targetLanguage: body?.targetLanguage,
      });
      respond(res, 200, result, req);
    } catch (err) {
      console.error("Failed to translate Litera dialog:", err);
      respond(res, 500, { translations: [], error: err.message }, req);
    }
    return;
  }

  if (method === "POST" && pathname === "/api/filter-inquiry-message") {
    try {
      const body = await readJson(req);
      const { text, language } = body || {};
      const result = await filterInquiryMessageWithAI({ text, language });
      respond(res, 200, result, req);
    } catch (err) {
      console.error("Failed to filter inquiry message:", err);
      respond(
        res,
        500,
        {
          allowed: false,
          reason:
            "Ошибка проверки сообщения. Пожалуйста, попробуйте еще раз.",
          message: err.message,
        },
        req,
      );
    }
    return;
  }

  if (method === "POST" && pathname === "/api/dedupe-books") {
    try {
      const body = await readJson(req);
      if (!Array.isArray(body.books) || body.books.length > 150) {
        respond(res, 400, { error: "Expected up to 150 books" }, req);
        return;
      }
      if (
        body.books.some(
          (book) =>
            !book ||
            typeof book.title !== "string" ||
            typeof book.store !== "string" ||
            !validImageUrl(book.image),
        )
      ) {
        respond(
          res,
          400,
          { error: "Books contain invalid image URLs or fields" },
          req,
        );
        return;
      }

      const books = await dedupeBooks(body.books, String(body.query ?? ""));
      respond(res, 200, { books }, req);
    } catch (error) {
      console.error("Book cover comparison failed:", error.message);
      respond(res, 500, { error: "Could not compare book covers" }, req);
    }
    return;
  }

  // SPA fallback when serving built dist locally
  const indexPath = path.join(appDir, "dist", "index.html");
  if (
    method === "GET" &&
    !pathname.startsWith("/api") &&
    fs.existsSync(indexPath)
  ) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    fs.createReadStream(indexPath).pipe(res);
    return;
  }

  respond(res, 404, { error: "Not found" }, req);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Litera API listening on ${PORT}`);
});
