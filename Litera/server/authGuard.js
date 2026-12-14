import workerEnv from "./workerEnv.js";
import { isSameOriginRequest } from "./sameOrigin.js";
import {
  PUBLIC_CACHEABLE_TABLES,
  PUBLIC_COLUMNS,
  resolveCanonicalTable,
} from "./hasuraProxy.js";

export const SESSION_COOKIE_NAME = "litera_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_ISSUER = "litera";
const SESSION_AUDIENCE = "litera-web";

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PATCH", "DELETE"]);
const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

const PUBLIC_READ_TABLES = new Set([
  "books",
  "books_on_home_page",
  "book_picks",
  "discounts",
  "new_books",
  "exchange_rate",
  "announcements",
  "feedbacks",
]);

const SELF_EDITABLE_USER_FIELDS = new Set([
  "firstName",
  "lastName",
  "phone",
  "adresses",
]);

const PRIVILEGED_ONLY_MUTATION_USER_FIELDS = new Set([
  "status",
  "role",
  "roles",
  "email",
  "password_hash",
  "id",
]);

const memoryRevocationStore = new Map();

export function clearRevocationCacheForTests() {
  memoryRevocationStore.clear();
}

function getSessionSecret(env) {
  const procEnv =
    typeof globalThis !== "undefined" && globalThis.process?.env
      ? globalThis.process.env
      : {};
  const secret = String(
    env?.SESSION_SECRET ||
      env?.NHOST_ADMIN_SECRET ||
      env?.HASURA_GRAPHQL_ADMIN_SECRET ||
      procEnv.SESSION_SECRET ||
      procEnv.NHOST_ADMIN_SECRET ||
      procEnv.HASURA_GRAPHQL_ADMIN_SECRET ||
      "",
  ).trim();
  if (!secret || secret.includes("{{")) return null;
  return secret;
}

export function normalizeUserRoles(user) {
  const status = String(user?.status || "user").trim().toLowerCase();
  const rawRole = user?.roles ?? user?.role;
  const isPrivilegedStatus =
    status === "privileged" ||
    status === "привилегированный" ||
    rawRole === "privileged";

  if (!isPrivilegedStatus) {
    return ["user"];
  }

  let parsedRoles = [];
  if (Array.isArray(rawRole)) {
    parsedRoles = rawRole;
  } else if (typeof rawRole === "string" && rawRole.trim()) {
    try {
      const parsed = JSON.parse(rawRole);
      if (Array.isArray(parsed)) parsedRoles = parsed;
      else if (typeof parsed === "string") parsedRoles = [parsed];
    } catch {
      parsedRoles = rawRole.split(",").map((r) => r.trim());
    }
  }

  const roleSet = new Set(["vip"]);
  for (const r of parsedRoles) {
    if (!r || typeof r !== "string") continue;
    const norm = r.trim().toLowerCase();
    if (norm === "admin" || norm === "админ" || norm === "administrator") {
      roleSet.add("admin");
    } else if (
      norm === "developer" ||
      norm === "девелопер" ||
      norm === "dev" ||
      norm === "разработчик"
    ) {
      roleSet.add("developer");
    } else if (norm === "vip" || norm === "вип") {
      roleSet.add("vip");
    }
  }
  return Array.from(roleSet);
}

function toBase64Url(bytes) {
  let binary = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  const padded =
    str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function hmacSha256(secret, data) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return toBase64Url(new Uint8Array(sig));
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function generateJti() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

function pruneExpiredMemoryRevocations(now = Date.now()) {
  for (const [key, expiresAt] of memoryRevocationStore.entries()) {
    if (expiresAt && now > expiresAt) {
      memoryRevocationStore.delete(key);
    }
  }
}

async function isJtiRevoked(jti, env) {
  const kv = env?.SESSION_REVOCATION_KV;
  if (kv?.get) {
    const val = await kv.get(`revoked:${jti}`);
    if (val) return true;
  }
  pruneExpiredMemoryRevocations();
  return memoryRevocationStore.has(`revoked:${jti}`);
}

async function markJtiRevoked(jti, ttlSec, env) {
  const kv = env?.SESSION_REVOCATION_KV;
  if (kv?.put) {
    await kv.put(`revoked:${jti}`, "1", { expirationTtl: ttlSec });
    return;
  }
  pruneExpiredMemoryRevocations();
  memoryRevocationStore.set(`revoked:${jti}`, Date.now() + ttlSec * 1000);
}

export function parseCookieHeaderValue(cookieHeader, cookieName) {
  if (!cookieHeader || !cookieName) return null;
  const escaped = cookieName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)`).exec(cookieHeader);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function extractSessionCookie(request) {
  const cookieHeader = request?.headers?.get?.("cookie") || "";
  return parseCookieHeaderValue(cookieHeader, SESSION_COOKIE_NAME);
}

export function buildSessionCookieHeader(token, isHttps = false) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}${isHttps ? "; Secure" : ""}`;
}

export function buildClearSessionCookies(isHttps = false) {
  return [
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`,
    `user=; Path=/; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`,
  ];
}

export async function signSessionToken(
  user,
  env = workerEnv,
  { ttlMs = SESSION_TTL_MS } = {},
) {
  const secret = getSessionSecret(env);
  if (!secret) {
    throw new Error("SESSION_SECRET is not configured");
  }
  const now = Date.now();
  const roles = normalizeUserRoles(user);
  const payload = {
    iss: SESSION_ISSUER,
    aud: SESSION_AUDIENCE,
    jti: generateJti(),
    uid: String(user.id),
    firstName: String(user.firstName || user.firstname || ""),
    lastName: String(user.lastName || user.lastname || ""),
    email: String(user.email || ""),
    status: String(user.status || "user"),
    roles,
    iat: now,
    exp: now + ttlMs,
  };
  const payloadB64 = toBase64Url(
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  const sig = await hmacSha256(secret, payloadB64);
  return `${payloadB64}.${sig}`;
}

export async function verifySessionToken(token, env = null) {
  if (!token || typeof token !== "string") return null;
  const secret = getSessionSecret(env);
  if (!secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return null;

  try {
    const expectedSig = await hmacSha256(secret, payloadB64);
    if (!timingSafeEqual(providedSig, expectedSig)) return null;
    const payloadJson = new TextDecoder().decode(fromBase64Url(payloadB64));
    const payload = JSON.parse(payloadJson);
    if (!payload?.uid || !payload?.exp || !payload?.jti) return null;
    if (payload.iss !== SESSION_ISSUER || payload.aud !== SESSION_AUDIENCE) {
      return null;
    }
    if (Date.now() > Number(payload.exp)) return null;
    if (await isJtiRevoked(payload.jti, env)) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function getVerifiedSession(request, env = null) {
  const token = extractSessionCookie(request);
  if (!token) return null;
  return await verifySessionToken(token, env);
}

export async function revokeSessionFromRequest(request, env = null) {
  const token = extractSessionCookie(request);
  if (!token) return { ok: true, revoked: false };
  const session = await verifySessionToken(token, env);
  if (!session?.jti) return { ok: true, revoked: false };
  const remainingSec = Math.max(
    60,
    Math.ceil((Number(session.exp) - Date.now()) / 1000) + 60,
  );
  await markJtiRevoked(session.jti, remainingSec, env);
  return { ok: true, revoked: true, jti: session.jti };
}

export function isPrivilegedSession(session) {
  if (!session) return false;
  const status = String(session.status || "").trim().toLowerCase();
  if (status === "privileged" || status === "привилегированный") {
    return true;
  }
  if (Array.isArray(session.roles)) {
    return session.roles.some((r) => {
      const norm = String(r || "").trim().toLowerCase();
      return (
        norm === "admin" ||
        norm === "developer" ||
        norm === "vip" ||
        norm === "privileged"
      );
    });
  }
  return false;
}

function jsonErr(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

export async function requirePrivilegedUser(request, env = null) {
  const session = await getVerifiedSession(request, env);
  if (!session) {
    return { response: jsonErr("Authentication required", 401), user: null };
  }
  if (!isPrivilegedSession(session)) {
    return {
      response: jsonErr("Forbidden: privileged access required", 403),
      user: null,
    };
  }
  return { user: session, session, response: null };
}

function appendQueryParam(urlStr, key, val) {
  const u = new URL(urlStr);
  u.searchParams.set(key, val);
  return u.toString();
}

function getStrictSingleEqParam(searchParams, key) {
  if (searchParams.has("or")) return { hasOr: true, values: [] };
  const values = searchParams.getAll(key);
  return { hasOr: false, values };
}

function checkAndScopeOwnerParam(request, paramName, ownerId) {
  const url = new URL(request.url);
  const { hasOr, values } = getStrictSingleEqParam(url.searchParams, paramName);
  if (hasOr) {
    return { ok: false };
  }
  if (values.length === 0) {
    const scopedUrl = appendQueryParam(
      request.url,
      paramName,
      `eq.${ownerId}`,
    );
    return { ok: true, scopedUrl };
  }
  if (values.length !== 1) {
    return { ok: false };
  }
  const v = values[0];
  if (!v.startsWith("eq.") || v.slice(3) !== String(ownerId)) {
    return { ok: false };
  }
  return { ok: true, scopedUrl: request.url };
}

/**
 * Server-side authorization & integrity guard for /api/rest/v1/* and /rest/v1/*.
 */
export async function authorizeRestRequest(request, env = null) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (MUTATING_METHODS.has(method) && !isSameOriginRequest(request)) {
    return {
      response: jsonErr("Forbidden: cross-origin state-changing request", 403),
    };
  }

  if (!ALLOWED_METHODS.has(method)) {
    return { response: jsonErr("Method not allowed", 405) };
  }

  const tableMatch = /^\/(?:api\/)?rest\/v1\/([A-Za-z0-9_]+)\/?$/.exec(
    url.pathname,
  );
  const rawTable = tableMatch ? tableMatch[1] : "";
  const table = resolveCanonicalTable(rawTable);

  if (!table || !PUBLIC_COLUMNS[table]) {
    return { response: jsonErr(`Table not found: ${rawTable || "unknown"}`, 404) };
  }

  const session = await getVerifiedSession(request, env);
  const admin = isPrivilegedSession(session);

  // 1. Public read tables (cacheable on GET/HEAD)
  if (PUBLIC_READ_TABLES.has(table)) {
    if (method === "GET" || method === "HEAD") {
      return {
        request,
        session,
        cacheable: PUBLIC_CACHEABLE_TABLES.has(table),
      };
    }

    if (table === "feedbacks") {
      if (!session) {
        return { response: jsonErr("Authentication required", 401) };
      }
      if (method === "POST") {
        const rawBody = await request.clone().json().catch(() => null);
        if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
          return { response: jsonErr("Invalid feedback payload", 400) };
        }
        const nextReq = new Request(request.url, {
          method,
          headers: request.headers,
          body: JSON.stringify({ ...rawBody, user_id: session.uid }),
        });
        return { request: nextReq, session, cacheable: false };
      }
      if (!admin) {
        const scoped = checkAndScopeOwnerParam(request, "user_id", session.uid);
        if (!scoped.ok) {
          return {
            response: jsonErr("Forbidden: cannot modify another user's review", 403),
          };
        }
        const nextReq =
          scoped.scopedUrl === request.url
            ? request
            : new Request(scoped.scopedUrl, {
                method,
                headers: request.headers,
                body:
                  method === "PATCH"
                    ? await request.clone().arrayBuffer()
                    : undefined,
              });
        return { request: nextReq, session, cacheable: false };
      }
      return { request, session, cacheable: false };
    }

    if (!session) {
      return { response: jsonErr("Authentication required", 401) };
    }
    if (!admin) {
      return { response: jsonErr("Forbidden: admin privileges required", 403) };
    }
    return { request, session, cacheable: false };
  }

  // 2. Coupons table
  if (table === "coupons") {
    if (method === "GET" || method === "HEAD") {
      if (admin) return { request, session, cacheable: false };
      const codeCheck = getStrictSingleEqParam(url.searchParams, "code");
      if (
        !codeCheck.hasOr &&
        codeCheck.values.length === 1 &&
        codeCheck.values[0].startsWith("eq.") &&
        codeCheck.values[0].slice(3).trim().length > 0
      ) {
        return { request, session, cacheable: false };
      }
      return { response: jsonErr("Forbidden", session ? 403 : 401) };
    }
    if (!session) return { response: jsonErr("Authentication required", 401) };
    if (!admin) {
      return { response: jsonErr("Forbidden: admin privileges required", 403) };
    }
    return { request, session, cacheable: false };
  }

  // 3. Order coupons & Inquiries (strictly privileged on REST; guests/users use /api/support/inquiry*)
  if (table === "order_coupons" || table === "inquiries") {
    if (!session) return { response: jsonErr("Authentication required", 401) };
    if (!admin) {
      return { response: jsonErr("Forbidden: admin privileges required", 403) };
    }
    return { request, session, cacheable: false };
  }

  // 4. Orders table (GET owner-scoped for users, all for admins; POST/PATCH/DELETE blocked on REST)
  if (table === "orders_in_progress") {
    if (method === "POST" || method === "PATCH" || method === "DELETE") {
      return {
        response: jsonErr(
          "Order mutations via REST proxy are disabled; use POST /api/orders or POST /api/admin/orders/status",
          403,
        ),
      };
    }
    if (!session) return { response: jsonErr("Authentication required", 401) };
    if (!admin) {
      const scoped = checkAndScopeOwnerParam(request, "user_id", session.uid);
      if (!scoped.ok) {
        return {
          response: jsonErr("Forbidden: cannot access another customer's orders", 403),
        };
      }
      if (scoped.scopedUrl !== request.url) {
        return {
          request: new Request(scoped.scopedUrl, {
            method,
            headers: request.headers,
          }),
          session,
          cacheable: false,
        };
      }
    }
    return { request, session, cacheable: false };
  }

  // 5. Cart table (strictly owner-scoped for all authenticated users)
  if (table === "cart") {
    if (!session) return { response: jsonErr("Authentication required", 401) };
    if (method === "POST") {
      const rawBody = await request.clone().json().catch(() => null);
      if (!rawBody || typeof rawBody !== "object") {
        return { response: jsonErr("Invalid cart payload", 400) };
      }
      const bindOwner = (row) => {
        const obj = row && typeof row === "object" ? row : {};
        return { ...obj, user_id: session.uid };
      };
      const bound = Array.isArray(rawBody)
        ? rawBody.map(bindOwner)
        : bindOwner(rawBody);
      return {
        request: new Request(request.url, {
          method,
          headers: request.headers,
          body: JSON.stringify(bound),
        }),
        session,
        cacheable: false,
      };
    }

    if (!admin) {
      const scoped = checkAndScopeOwnerParam(request, "user_id", session.uid);
      if (!scoped.ok) {
        return {
          response: jsonErr("Forbidden: cannot access another customer's cart", 403),
        };
      }
      if (scoped.scopedUrl !== request.url) {
        return {
          request: new Request(scoped.scopedUrl, {
            method,
            headers: request.headers,
            body:
              method === "PATCH"
                ? await request.clone().arrayBuffer()
                : undefined,
          }),
          session,
          cacheable: false,
        };
      }
    }
    return { request, session, cacheable: false };
  }

  // 6. User / app_users table
  if (table === "user") {
    if (method === "POST" || method === "DELETE") {
      return {
        response: jsonErr(
          "User creation and deletion via REST proxy are disabled",
          403,
        ),
      };
    }

    if (!session) return { response: jsonErr("Authentication required", 401) };

    if (method === "GET" || method === "HEAD") {
      if (!admin) {
        const scoped = checkAndScopeOwnerParam(request, "id", session.uid);
        if (!scoped.ok) {
          return {
            response: jsonErr("Forbidden: cannot access another user", 403),
          };
        }
        if (scoped.scopedUrl !== request.url) {
          return {
            request: new Request(scoped.scopedUrl, {
              method,
              headers: request.headers,
            }),
            session,
            cacheable: false,
          };
        }
      }
      return { request, session, cacheable: false };
    }

    if (method === "PATCH") {
      const rawBody = await request.clone().json().catch(() => null);
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return { response: jsonErr("Invalid profile update payload", 400) };
      }
      if (Object.prototype.hasOwnProperty.call(rawBody, "password_hash")) {
        return {
          response: jsonErr("Forbidden: password_hash cannot be updated via REST", 403),
        };
      }

      if (!admin) {
        const scoped = checkAndScopeOwnerParam(request, "id", session.uid);
        if (!scoped.ok) {
          return {
            response: jsonErr("Forbidden: cannot modify another user", 403),
          };
        }
        for (const key of Object.keys(rawBody)) {
          if (PRIVILEGED_ONLY_MUTATION_USER_FIELDS.has(key)) {
            return {
              response: jsonErr(`Forbidden: field '${key}' cannot be modified`, 403),
            };
          }
        }
        const cleaned = {};
        for (const key of Object.keys(rawBody)) {
          if (SELF_EDITABLE_USER_FIELDS.has(key)) {
            cleaned[key] = rawBody[key];
          }
        }
        return {
          request: new Request(scoped.scopedUrl, {
            method,
            headers: request.headers,
            body: JSON.stringify(cleaned),
          }),
          session,
          cacheable: false,
        };
      }

      const adminCleaned = { ...rawBody };
      delete adminCleaned.password_hash;
      delete adminCleaned.id;
      return {
        request: new Request(request.url, {
          method,
          headers: request.headers,
          body: JSON.stringify(adminCleaned),
        }),
        session,
        cacheable: false,
      };
    }
  }

  return { response: jsonErr("Forbidden", 403) };
}
