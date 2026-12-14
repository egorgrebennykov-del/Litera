import workerEnv from "./workerEnv.js";
import {
  processLiteraChat,
  filterInquiryMessageWithAI,
  translateLiteraDialog,
} from "./literaAssistantService.js";
import { sendEmailJsEmail } from "./emailJsService.js";
import { handleEmailSendRoute, handleEmailTestRoute } from "./emailRoutes.js";
import { handleRestProxy, hasuraGraphQL, resolveNhostConfig, computeWeakSha256Etag, matchesIfNoneMatch } from "./hasuraProxy.js";
import {
  authorizeRestRequest,
  getVerifiedSession,
  requirePrivilegedUser,
} from "./authGuard.js";
import { handleAuthRoute } from "./authRoutes.js";
import { handleOrderRoute } from "./orderRoutes.js";
import { handleSupportRoute } from "./supportRoutes.js";
import { handleCatalogRoute } from "./catalogRoutes.js";
import { isYandexDiskUrl, resolveYandexDiskImageUrl } from "./yandexDiskImage.js";
import { enrichBookDescription } from "./bookDescriptionService.js";
import { isSameOriginRequest } from "./sameOrigin.js";
import { isExternalAiDisabled, redactPiiForExternalAi } from "./piiRedaction.js";
import { moderateReview } from "../utils/geminiModeration.js";
import { executeCatalogActionById } from "./catalogActionsService.js";
import { buildSearchBookPatterns } from "../utils/nhostClient.js";
import { pruneExpiredMessages } from "../utils/messageRetention.js";
import {
  SITE_ORIGIN,
  STATIC_ASSET_EXT_RE,
  NOINDEX_ROUTE_RE,
  KNOWN_SPA_ROUTE_RE,
  ROBOTS_TXT_BODY,
  LLMS_TXT_BODY,
  applySecurityHeaders,
  buildDynamicSitemapXml,
  buildLlmsFullTxt,
  buildCatalogJson,
  fetchBookForSeo,
  injectBookSeoIntoHtml,
  injectCatalogSsrIntoHtml,
  fetchPublicCatalogBooks,
  fetchInitialAnnouncements,
} from "./seoAndSecurity.js";

const ACTIONS = {
  "update-book-picks": {
    id: "update-book-picks",
    name: "Update Book Picks",
    workflowFile: "update-book-picks.yml",
  },
  "update-home-books": {
    id: "update-home-books",
    name: "Update Homepage Books",
    workflowFile: "update-home-books.yml",
  },
  "update-new-books": {
    id: "update-new-books",
    name: "Update New Books",
    workflowFile: "update-new-books.yml",
  },
  "update-exchange-rate": {
    id: "update-exchange-rate",
    name: "Update Exchange Rate",
    workflowFile: "update-exchange-rate.yml",
  },
  "update-discounts": {
    id: "update-discounts",
    name: "Update Discount Books",
    workflowFile: "update-discounts.yml",
  },
};

const actionStatuses = {};
for (const key of Object.keys(ACTIONS)) {
  actionStatuses[key] = {
    status: "idle",
    lastRun: null,
    output: "",
    error: null,
  };
}

async function triggerSingleAction(actionId) {
  const action = ACTIONS[actionId];
  if (!action) {
    throw new Error(`Unknown action: ${actionId}`);
  }
  const startedAt = new Date().toISOString();
  actionStatuses[actionId] = {
    status: "running",
    startedAt,
    lastRun: startedAt,
    output: `[${new Date().toLocaleTimeString()}] Running ${action.name}...\n`,
    error: null,
  };

  try {
    const githubToken =
      globalThis.process?.env?.GITHUB_TOKEN ||
      globalThis.process?.env?.GH_TOKEN;
    if (githubToken) {
      fetch(
        `https://api.github.com/repos/egorgrebennykov-del/Litera/actions/workflows/${action.workflowFile}/dispatches`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${githubToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "Litera-App",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ref: "main" }),
        },
      ).catch(() => {});
    }

    const summary = await executeCatalogActionById(actionId);
    const finishedAt = new Date().toISOString();
    actionStatuses[actionId] = {
      status: "success",
      startedAt,
      finishedAt,
      lastRun: finishedAt,
      method: "auto-worker",
      output: `[${new Date().toLocaleTimeString()}] ${summary}\n`,
      error: null,
    };
    return actionStatuses[actionId];
  } catch (err) {
    const finishedAt = new Date().toISOString();
    actionStatuses[actionId] = {
      status: "error",
      startedAt,
      finishedAt,
      lastRun: finishedAt,
      output: `[${new Date().toLocaleTimeString()}] Error: ${err.message}\n`,
      error: err.message,
    };
    throw err;
  }
}

async function runScheduledCatalogActions(env) {
  const now = new Date();
  const isMonday = now.getUTCDay() === 1;
  const isFirstOfMonth = now.getUTCDate() === 1;

  const order = ["update-exchange-rate", "update-discounts"];
  if (isMonday) {
    order.push("update-new-books", "update-book-picks");
  }
  if (isFirstOfMonth) {
    order.push("update-home-books");
  }

  for (const id of order) {
    try {
      await triggerSingleAction(id);
    } catch (err) {
      console.warn(`Auto action ${id} warning:`, err.message);
    }
  }

  // 30-day inquiry chat retention cleanup (Postgres `json` column => `$chat: json!`)
  const { graphqlUrl, adminSecret } = resolveNhostConfig(env);
  if (!graphqlUrl || !adminSecret) return;
  try {
    const data = await hasuraGraphQL(
      env,
      `query PruneInquiries { inquiries { id chat } }`,
    );
    const rows = Array.isArray(data?.inquiries) ? data.inquiries : [];
    const nowMs = Date.now();
    for (const row of rows) {
      if (!row?.id || !Array.isArray(row.chat) || row.chat.length === 0) {
        continue;
      }
      const { messages: pruned, removedCount } = pruneExpiredMessages(
        row.chat,
        { nowMs },
      );
      if (removedCount === 0) continue;
      await hasuraGraphQL(
        env,
        `mutation UpdateInquiryChat($id: uuid!, $chat: json!) {
          update_inquiries_by_pk(pk_columns: { id: $id }, _set: { chat: $chat }) { id }
        }`,
        { id: row.id, chat: pruned },
      ).catch(() => {});
    }
  } catch (err) {
    console.warn("Scheduled 30-day inquiry retention cleanup failed:", err.message);
  }
}

function syncProcessEnv(env) {
  if (!globalThis.process) {
    globalThis.process = { env: {} };
  }
  if (!globalThis.process.env) {
    globalThis.process.env = {};
  }
  const target = globalThis.process.env;
  for (const [k, v] of Object.entries(workerEnv || {})) {
    if (typeof v === "string" && v && !target[k]) {
      target[k] = v;
    }
  }
  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v === "string" && v) {
      target[k] = v;
    }
  }
  if (!target.GEMINI_API_KEY && target.VITE_GEMINI_API_KEY) {
    target.GEMINI_API_KEY = target.VITE_GEMINI_API_KEY;
  }
  if (!target.NHOST_SUBDOMAIN && target.VITE_NHOST_SUBDOMAIN) {
    target.NHOST_SUBDOMAIN = target.VITE_NHOST_SUBDOMAIN;
  }
  if (!target.NHOST_REGION && target.VITE_NHOST_REGION) {
    target.NHOST_REGION = target.VITE_NHOST_REGION;
  }
  if (!target.NHOST_GRAPHQL_URL && target.VITE_NHOST_GRAPHQL_URL) {
    target.NHOST_GRAPHQL_URL = target.VITE_NHOST_GRAPHQL_URL;
  }
}

function getAllowedCorsOrigin(origin) {
  const clean = String(origin || "").trim();
  if (
    clean === SITE_ORIGIN ||
    /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(clean)
  ) {
    return clean;
  }
  return SITE_ORIGIN;
}

function makeJsonResponse(requestOrigin = SITE_ORIGIN) {
  const allowedOrigin = getAllowedCorsOrigin(requestOrigin);
  return function jsonResponse(body, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": allowedOrigin,
        Vary: "Origin",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS, PATCH, DELETE",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
        ...extraHeaders,
      },
    });
  };
}

function resolveHighResImageUrl(sourceUrl) {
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

async function handleEnhanceImage(request, urlObj) {
  const sourceUrl = urlObj.searchParams.get("url") || "";
  const titleHint = urlObj.searchParams.get("title") || "";
  const jsonResponse = makeJsonResponse(request.headers.get("origin"));
  if (!sourceUrl) {
    return jsonResponse({ error: "Invalid image URL" }, 400);
  }

  const cache = globalThis.caches?.default;
  if (cache) {
    try {
      const cachedRes = await cache.match(request);
      if (cachedRes) return cachedRes;
    } catch {
      // ignore cache read errors
    }
  }

  let resolved = resolveHighResImageUrl(sourceUrl);

  const astMatch = resolved.match(/(AS[ET]\d{6,18})/i);
  if (astMatch) {
    resolved = `https://cdn.ast.ru/v2/${astMatch[1].toUpperCase()}/COVER/cover1__w340.jpg`;
    return Response.redirect(resolved, 302);
  }

  if (isYandexDiskUrl(resolved)) {
    const previewUrl = await resolveYandexDiskImageUrl(resolved, { titleHint });
    if (previewUrl) {
      return Response.redirect(previewUrl, 302);
    }
    return jsonResponse({ error: "Image not available on storage" }, 404);
  }

  if (resolved.startsWith("http://") || resolved.startsWith("https://")) {
    return Response.redirect(resolved, 302);
  }

  return jsonResponse({ error: "Could not load image" }, 404);
}

async function cachedPublicCatalogJson(request, env, ctx, buildPayloadFn) {
  const edgeCache =
    typeof globalThis.caches !== "undefined" && globalThis.caches?.default
      ? globalThis.caches.default
      : null;
  const cacheKey = edgeCache ? new Request(request.url, { method: "GET" }) : null;

  if (edgeCache && cacheKey) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        const etag = cached.headers.get("etag");
        if (
          etag &&
          matchesIfNoneMatch(request.headers.get("if-none-match"), etag)
        ) {
          return new Response(null, {
            status: 304,
            headers: {
              "Cache-Control":
                "public, max-age=60, s-maxage=300, stale-while-revalidate=1800",
              ETag: etag,
            },
          });
        }
        return cached;
      }
    } catch {
      // ignore
    }
  }

  const payload = await buildPayloadFn();
  const bodyStr = JSON.stringify(payload);
  const etag = await computeWeakSha256Etag(bodyStr);
  const cacheControl =
    "public, max-age=60, s-maxage=300, stale-while-revalidate=1800";

  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        "Cache-Control": cacheControl,
        ETag: etag,
      },
    });
  }

  const res = new Response(bodyStr, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      ETag: etag,
    },
  });

  if (edgeCache && cacheKey && ctx?.waitUntil) {
    ctx.waitUntil(edgeCache.put(cacheKey, res.clone()));
  }
  return res;
}

export default {
  async scheduled(event, env, ctx) {
    syncProcessEnv(env);
    const task = runScheduledCatalogActions(env);
    if (ctx?.waitUntil) {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },

  async fetch(request, env, ctx) {
    try {
      syncProcessEnv(env);

      const urlObj = new URL(request.url);
      const { pathname } = urlObj;
      const method = request.method.toUpperCase();
      const requestOrigin = request.headers.get("origin");
      const jsonResponse = makeJsonResponse(requestOrigin);

      if (method === "OPTIONS") {
        const allowedOrigin = getAllowedCorsOrigin(requestOrigin);
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": allowedOrigin,
            Vary: "Origin",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS, PATCH, DELETE",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey",
          },
        });
      }

      if (pathname === "/api/catalog" || pathname === "/api/catalog/facets") {
        const catalogRes = await handleCatalogRoute(
          request,
          env,
          urlObj,
          jsonResponse,
        );
        if (catalogRes) return catalogRes;
      }

      // PostgREST-style Hasura proxy with authGuard + ETag + Edge Cache
      if (
        pathname.startsWith("/rest/v1/") ||
        pathname.startsWith("/api/rest/v1/")
      ) {
        const authz = await authorizeRestRequest(request, env);
        if (authz.response) {
          return authz.response;
        }
        const guardedRequest = authz.request || request;
        const hasCookieOrAuth = Boolean(
          guardedRequest.headers.get("authorization") ||
            guardedRequest.headers.get("cookie")?.includes("litera_session="),
        );
        const edgeCache =
          (method === "GET" || method === "HEAD") &&
          authz.cacheable === true &&
          !hasCookieOrAuth &&
          typeof globalThis.caches !== "undefined" &&
          globalThis.caches?.default
            ? globalThis.caches.default
            : null;
        const edgeCacheKey = edgeCache
          ? new Request(guardedRequest.url, { method: "GET" })
          : null;

        if (edgeCache && edgeCacheKey && method === "GET") {
          try {
            const cached = await edgeCache.match(edgeCacheKey);
            if (cached) {
              const etag = cached.headers.get("etag");
              if (
                etag &&
                matchesIfNoneMatch(
                  guardedRequest.headers.get("if-none-match"),
                  etag,
                )
              ) {
                return new Response(null, {
                  status: 304,
                  headers: {
                    "Cache-Control":
                      cached.headers.get("cache-control") ||
                      "public, max-age=60, s-maxage=300",
                    ETag: etag,
                  },
                });
              }
              const hitHeaders = new Headers(cached.headers);
              hitHeaders.set("X-Worker-Edge-Cache", "HIT");
              return new Response(cached.body, {
                status: cached.status,
                headers: hitHeaders,
              });
            }
          } catch {
            // ignore edge cache match error
          }
        }

        const restResponse = await handleRestProxy(guardedRequest, env);
        if (
          edgeCache &&
          edgeCacheKey &&
          method === "GET" &&
          restResponse?.status === 200 &&
          (restResponse.headers.get("cache-control") || "").includes("public")
        ) {
          if (ctx?.waitUntil) {
            ctx.waitUntil(edgeCache.put(edgeCacheKey, restResponse.clone()));
          }
        }
        return restResponse;
      }

      // Auth & admin user management routes
      if (pathname.startsWith("/api/auth/") || pathname === "/api/admin/users") {
        const authRes = await handleAuthRoute(request, env, urlObj, jsonResponse);
        if (authRes) return authRes;
      }

      // Authoritative order creation & admin status routes
      if (
        pathname === "/api/orders" ||
        pathname === "/api/admin/orders/status"
      ) {
        const orderRes = await handleOrderRoute(
          request,
          env,
          urlObj,
          ctx,
          jsonResponse,
        );
        if (orderRes) return orderRes;
      }

      // Owner-scoped customer/guest support inquiry routes
      if (pathname.startsWith("/api/support/inquiry")) {
        const supportRes = await handleSupportRoute(
          request,
          env,
          urlObj,
          jsonResponse,
        );
        if (supportRes) return supportRes;
      }

      // Centralized rate-limited transactional email routes
      if (method === "POST" && pathname === "/api/email/send") {
        return handleEmailSendRoute(request, env, jsonResponse);
      }

      if (method === "POST" && pathname === "/api/email/test") {
        return handleEmailTestRoute(request, env, jsonResponse);
      }

      if (method === "POST" && pathname === "/api/moderate-feedback") {
        if (!isSameOriginRequest(request)) {
          return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
        }
        const session = await getVerifiedSession(request, env);
        if (!session) {
          return jsonResponse({ error: "Authentication required" }, 401);
        }
        const body = await request.json().catch(() => null);
        const rawText = typeof body?.text === "string" ? body.text.trim().slice(0, 4000) : "";
        const safeText = isExternalAiDisabled(env)
          ? rawText
          : redactPiiForExternalAi(rawText);
        const result = await moderateReview(safeText, env);
        return jsonResponse(result, 200);
      }

      if (method === "GET" && pathname === "/health") {
        return jsonResponse({ ok: true, store: "Litera" });
      }

      if (method === "POST" && pathname === "/api/warmup") {
        return jsonResponse({ ready: true });
      }

      if (method === "GET" && pathname === "/api/enhance-image") {
        return handleEnhanceImage(request, urlObj);
      }

      if (method === "GET" && pathname === "/api/catalog-status") {
        return jsonResponse({
          latest_catalog_update: "2026-10-30 16:44:35",
          total_catalogs: 210,
        });
      }

      if (method === "GET" && pathname === "/api/search-books") {
        const q = urlObj.searchParams.get("q") ?? "";
        try {
          return await cachedPublicCatalogJson(request, env, ctx, async () => {
            let rows;
            if (q.trim()) {
              const { mainPatterns, extraPatterns } = buildSearchBookPatterns(q);
              if (mainPatterns.length > 0 || extraPatterns.length > 0) {
                const data = await hasuraGraphQL(
                  env,
                  `query WorkerSearchBooks($pats: String!, $extra: String!) {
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
                  env,
                  `query WorkerFallbackBooks {
                    books(where: { image: { _is_null: false } }, order_by: { id: asc }, limit: 100) {
                      id name price publisher image info
                    }
                  }`,
                );
                rows = data?.books || [];
              }
            } else {
              const data = await hasuraGraphQL(
                env,
                `query WorkerListBooks {
                  books(where: { image: { _is_null: false } }, order_by: { id: asc }, limit: 100) {
                    id name price publisher image info
                  }
                }`,
              );
              rows = data?.books || [];
            }
            return { products: rows };
          });
        } catch (err) {
          return jsonResponse({ error: err.message }, 500);
        }
      }

      if (method === "GET" && pathname === "/api/book-details") {
        const id = urlObj.searchParams.get("id");
        try {
          return await cachedPublicCatalogJson(request, env, ctx, async () => {
            let product = null;
            if (id && /^\d+$/.test(String(id).trim())) {
              const data = await hasuraGraphQL(
                env,
                `query WorkerBookDetails($id: bigint!) {
                  books_by_pk(id: $id) {
                    id name price publisher image info
                  }
                }`,
                { id: Number(id) },
              );
              product = data?.books_by_pk || null;
            } else if (!id) {
              const data = await hasuraGraphQL(
                env,
                `query WorkerFirstBook {
                  books(limit: 1) {
                    id name price publisher image info
                  }
                }`,
              );
              product = data?.books?.[0] || null;
            }
            if (product) {
              product = await enrichBookDescription(product, env, {
                persist: true,
                ctx,
              });
            }
            return { product };
          });
        } catch (err) {
          return jsonResponse({ error: err.message }, 500);
        }
      }

      if (method === "POST" && pathname === "/api/litera-chat") {
        if (!isSameOriginRequest(request)) {
          return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
        }
        try {
          const body = await request.json().catch(() => ({}));
          const isSse = request.headers
            .get("accept")
            ?.includes("text/event-stream");

          if (isSse) {
            const encoder = new TextEncoder();
            const { readable, writable } = new TransformStream();
            const writer = writable.getWriter();

            const runAsync = async () => {
              try {
                const onStatus = (status) => {
                  writer
                    .write(
                      encoder.encode(
                        `data: ${JSON.stringify({ type: "status", status })}\n\n`,
                      ),
                    )
                    .catch(() => {});
                };
                const result = await processLiteraChat({ ...body, onStatus });
                await writer.write(
                  encoder.encode(
                    `data: ${JSON.stringify({ type: "result", ...result })}\n\n`,
                  ),
                );
              } catch {
                await writer
                  .write(
                    encoder.encode(
                      `data: ${JSON.stringify({
                        type: "result",
                        message:
                          body?.language === "en"
                            ? "Oops, it seems there was a minor connection glitch! 💜 Please try asking again."
                            : "Ой, кажется, произошла небольшая заминка со связью! 💜 Пожалуйста, попробуйте отправить вопрос ещё раз.",
                        emotion: "concerned",
                        books: [],
                      })}\n\n`,
                    ),
                  )
                  .catch(() => {});
              } finally {
                await writer.close().catch(() => {});
              }
            };

            const chatPromise = runAsync();
            if (ctx?.waitUntil) ctx.waitUntil(chatPromise);

            return new Response(readable, {
              status: 200,
              headers: {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-transform",
                Connection: "keep-alive",
              },
            });
          }

          const result = await processLiteraChat(body);
          return jsonResponse(result);
        } catch (err) {
          return jsonResponse(
            {
              error: "Litera assistant failed to respond",
              message: err.message,
            },
            500,
          );
        }
      }

      if (method === "POST" && pathname === "/api/litera-translate") {
        if (!isSameOriginRequest(request)) {
          return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
        }
        try {
          const body = await request.json().catch(() => ({}));
          const result = await translateLiteraDialog({
            messages: body?.messages,
            targetLanguage: body?.targetLanguage,
          });
          return jsonResponse(result);
        } catch (err) {
          return jsonResponse({ translations: [], error: err.message }, 500);
        }
      }

      if (method === "POST" && pathname === "/api/filter-inquiry-message") {
        if (!isSameOriginRequest(request)) {
          return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
        }
        try {
          const body = await request.json().catch(() => ({}));
          const { text, language } = body || {};
          const result = await filterInquiryMessageWithAI({ text, language });
          return jsonResponse(result);
        } catch (err) {
          return jsonResponse(
            {
              allowed: false,
              reason:
                "Ошибка проверки сообщения. Пожалуйста, попробуйте еще раз.",
              message: err.message,
            },
            500,
          );
        }
      }

      // Privileged endpoints (protected by requirePrivilegedUser)
      if (method === "POST" && pathname === "/api/send-inquiry-email") {
        if (!isSameOriginRequest(request)) {
          return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
        }
        const auth = await requirePrivilegedUser(request, env);
        if (auth.response) return auth.response;

        try {
          const body = await request.json().catch(() => ({}));
          const { to, userName, subject, text, adminName } = body || {};
          if (!to || !text) {
            return jsonResponse(
              { error: "Missing required fields: to, text" },
              400,
            );
          }
          const result = await sendEmailJsEmail({
            to,
            template: "inquiry_reply",
            data: { userName, adminName, subject, text, language: "ru" },
            env,
          });
          if (!result.success) {
            return jsonResponse(
              { error: result.error || "Failed to send inquiry email" },
              result.statusCode || 502,
            );
          }
          return jsonResponse({ success: true, result });
        } catch (err) {
          return jsonResponse(
            { error: "Failed to send inquiry email", message: err.message },
            500,
          );
        }
      }

      if (method === "GET" && pathname === "/api/actions-status") {
        const auth = await requirePrivilegedUser(request, env);
        if (auth.response) return auth.response;
        return jsonResponse({ actions: actionStatuses });
      }

      if (method === "POST" && pathname === "/api/run-action") {
        if (!isSameOriginRequest(request)) {
          return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
        }
        const auth = await requirePrivilegedUser(request, env);
        if (auth.response) return auth.response;

        try {
          const body = await request.json().catch(() => ({}));
          const actionId = body?.actionId;
          const action = ACTIONS[actionId];
          if (!action) {
            return jsonResponse({ error: `Unknown action: ${actionId}` }, 400);
          }
          const runPromise = triggerSingleAction(actionId).catch(() => {});
          if (ctx?.waitUntil) {
            ctx.waitUntil(runPromise);
          }
          return jsonResponse({
            success: true,
            method: "auto-worker",
            message: `Started ${action.name}`,
          });
        } catch (err) {
          return jsonResponse({ error: err.message }, 500);
        }
      }

      if (method === "POST" && pathname === "/api/dedupe-books") {
        if (!isSameOriginRequest(request)) {
          return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
        }
        try {
          const body = await request.json().catch(() => ({}));
          const books = Array.isArray(body?.books) ? body.books : [];
          return jsonResponse({ books });
        } catch (err) {
          return jsonResponse({ error: err.message }, 500);
        }
      }

      if (pathname.startsWith("/api/")) {
        return jsonResponse({ error: "Endpoint not found" }, 404);
      }

      // SEO & AI Discovery Endpoints
      if ((method === "GET" || method === "HEAD") && pathname === "/robots.txt") {
        const headers = new Headers({
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        });
        applySecurityHeaders(headers);
        return new Response(method === "HEAD" ? null : ROBOTS_TXT_BODY, {
          status: 200,
          headers,
        });
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/llms.txt") {
        const headers = new Headers({
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
          "Access-Control-Allow-Origin": "*",
        });
        applySecurityHeaders(headers);
        return new Response(method === "HEAD" ? null : LLMS_TXT_BODY, {
          status: 200,
          headers,
        });
      }

      if (
        (method === "GET" || method === "HEAD") &&
        pathname === "/llms-full.txt"
      ) {
        const md = await buildLlmsFullTxt(env);
        const headers = new Headers({
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": "public, max-age=1800, stale-while-revalidate=86400",
          "Access-Control-Allow-Origin": "*",
        });
        applySecurityHeaders(headers);
        return new Response(method === "HEAD" ? null : md, {
          status: 200,
          headers,
        });
      }

      if (
        (method === "GET" || method === "HEAD") &&
        pathname === "/catalog.json"
      ) {
        const payload = JSON.stringify(await buildCatalogJson(env));
        const headers = new Headers({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=1800, stale-while-revalidate=86400",
          "Access-Control-Allow-Origin": "*",
        });
        applySecurityHeaders(headers);
        return new Response(method === "HEAD" ? null : payload, {
          status: 200,
          headers,
        });
      }

      if (
        (method === "GET" || method === "HEAD") &&
        pathname === "/sitemap.xml"
      ) {
        const xml = await buildDynamicSitemapXml(env);
        const headers = new Headers({
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
        });
        applySecurityHeaders(headers);
        return new Response(method === "HEAD" ? null : xml, {
          status: 200,
          headers,
        });
      }

      // Static assets & SPA shell with security headers, CSP, real 404, noindex & SSR meta
      if (env?.ASSETS) {
        let response = await env.ASSETS.fetch(request);
        let rawContentType = response?.headers?.get("Content-Type") || "";
        let isHtml = rawContentType.includes("text/html");

        if (STATIC_ASSET_EXT_RE.test(pathname) && (isHtml || !response?.ok)) {
          const headers = new Headers({
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
          });
          applySecurityHeaders(headers);
          return new Response("Not found", { status: 404, headers });
        }

        if ((!response || !response.ok) && !STATIC_ASSET_EXT_RE.test(pathname)) {
          response = await env.ASSETS.fetch(
            new Request(new URL("/index.html", request.url), { method: "GET" }),
          );
          rawContentType =
            response?.headers?.get("Content-Type") || "text/html; charset=utf-8";
          isHtml = true;
        }

        if (response && response.ok) {
          const headers = new Headers(response.headers);
          if (pathname.startsWith("/assets/")) {
            headers.set("Cache-Control", "public, max-age=31536000, immutable");
          } else if (isHtml) {
            headers.set("Cache-Control", "public, max-age=0, must-revalidate");
          } else {
            headers.set(
              "Cache-Control",
              "public, max-age=604800, stale-while-revalidate=86400",
            );
          }
          applySecurityHeaders(headers, { includeCsp: isHtml });

          if (!isHtml) {
            return new Response(response.body, {
              status: response.status,
              statusText: response.statusText,
              headers,
            });
          }

          if (/\.html$/i.test(pathname) && pathname !== "/index.html") {
            headers.set("X-Robots-Tag", "noindex, nofollow");
            const standaloneBody = method === "HEAD" ? null : await response.text();
            return new Response(standaloneBody, {
              status: 200,
              headers,
            });
          }

          const bookMatch = /^\/book\/([^/]+)\/?$/i.exec(pathname);
          let finalStatus = KNOWN_SPA_ROUTE_RE.test(pathname) ? 200 : 404;
          let htmlBody = await response.text();

          if (bookMatch) {
            const book = await fetchBookForSeo(bookMatch[1], env);
            const nhostCfg = resolveNhostConfig(env);
            if (book) {
              htmlBody = injectBookSeoIntoHtml(htmlBody, book, pathname);
            } else if (
              book === null &&
              nhostCfg.graphqlUrl &&
              nhostCfg.adminSecret
            ) {
              finalStatus = 404;
            }
          } else if (/^\/(?:featured|catalog)\/?$/i.test(pathname)) {
            const items = await fetchPublicCatalogBooks(env, { limit: 150 });
            htmlBody = injectCatalogSsrIntoHtml(htmlBody, pathname, items);
          }

          if (finalStatus === 200) {
            const initialAnns = await fetchInitialAnnouncements(env);
            if (Array.isArray(initialAnns)) {
              const safeJson = JSON.stringify(initialAnns).replace(
                /</g,
                "\\u003c",
              );
              htmlBody = htmlBody.replace(
                /<\/head>/i,
                `  <script>window.__LITERA_INITIAL_ANNOUNCEMENTS__=${safeJson};</script>\n  </head>`,
              );
            }
          }

          if (finalStatus === 404 || NOINDEX_ROUTE_RE.test(pathname)) {
            headers.set("X-Robots-Tag", "noindex, nofollow");
          }

          return new Response(method === "HEAD" ? null : htmlBody, {
            status: finalStatus,
            headers,
          });
        }
        return response;
      }

      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error("Worker unhandled fetch error:", err);
      return new Response(
        JSON.stringify({
          error: err?.message || "Internal server error",
          code: "INTERNAL_SERVER_ERROR",
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        },
      );
    }
  },
};
