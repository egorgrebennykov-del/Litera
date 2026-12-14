/**
 * Secure HTTP route handlers for server-side transactional email endpoints.
 * Shared between Cloudflare Worker (`server/worker.js`) and local Node server (`server/index.js`).
 */
import { isSameOriginRequest } from "./sameOrigin.js";
import { requirePrivilegedUser } from "./authGuard.js";
import {
  ALLOWED_TEMPLATES,
  checkRateLimit,
  sendEmailJsEmail,
  validateEmailAddress,
} from "./emailJsService.js";
import { hasuraGraphQL } from "./hasuraProxy.js";

const PUBLIC_AUTH_TEMPLATES = new Set([
  "registration_verification",
  "password_recovery",
]);

const PRIVILEGED_TEMPLATES = new Set([
  "order_confirmation",
  "order_status_update",
  "admin_notification",
  "inquiry_reply",
]);

const REGISTRATION_CODE_DAILY_LIMIT = 3;
const dailyCodeCounters = new Map();
const dailyCodeLocks = new Map();

function getClientIp(request) {
  return (
    request?.headers?.get?.("cf-connecting-ip") ||
    request?.headers?.get?.("x-forwarded-for")?.split(",")[0]?.trim() ||
    "local"
  );
}

async function getEmailFingerprint(email) {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(email),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function withDailyCodeLock(key, callback) {
  const previous = dailyCodeLocks.get(key) || Promise.resolve();
  let release;
  const lock = new Promise((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => lock);
  dailyCodeLocks.set(key, queued);
  await previous;
  try {
    return await callback();
  } finally {
    release();
    if (dailyCodeLocks.get(key) === queued) dailyCodeLocks.delete(key);
  }
}

async function reserveRegistrationCodeSend(email, env) {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const resetAt = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
  const retryAfterSec = Math.max(
    1,
    Math.ceil((resetAt - now.getTime()) / 1000),
  );
  const kv = env?.SESSION_REVOCATION_KV;

  try {
    const fingerprint = await getEmailFingerprint(email);
    const key = `signup-email-code:${day}:${fingerprint}`;
    return await withDailyCodeLock(key, async () => {
      let currentCount = 0;
      if (kv?.get && kv?.put) {
        const stored = await kv.get(key);
        if (stored) {
          const value = JSON.parse(stored);
          if (!Number.isInteger(value?.count) || value.count < 0) {
            throw new Error("Invalid daily registration code counter");
          }
          currentCount = value.count;
        }
      } else {
        for (const [storedKey, value] of dailyCodeCounters) {
          if (value.expiresAt <= now.getTime()) dailyCodeCounters.delete(storedKey);
        }
        currentCount = dailyCodeCounters.get(key)?.count || 0;
      }

      if (currentCount >= REGISTRATION_CODE_DAILY_LIMIT) {
        return { allowed: false, retryAfterSec };
      }

      const next = { count: currentCount + 1 };
      if (kv?.get && kv?.put) {
        await kv.put(key, JSON.stringify(next), {
          expirationTtl: Math.ceil((resetAt - now.getTime()) / 1000) + 86_400,
        });
      } else {
        dailyCodeCounters.set(key, {
          ...next,
          expiresAt: resetAt + 86_400_000,
        });
      }

      return {
        allowed: true,
        remaining: REGISTRATION_CODE_DAILY_LIMIT - next.count,
      };
    });
  } catch {
    return { error: "EMAIL_CODE_LIMIT_UNAVAILABLE" };
  }
}

export function resetEmailDailyLimitsForTests() {
  dailyCodeCounters.clear();
  dailyCodeLocks.clear();
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function lookupOrderInNhost(orderId, env) {
  if (!UUID_RE.test(String(orderId || ""))) return null;
  try {
    const data = await hasuraGraphQL(
      env,
      `query OrderForEmail($id: uuid!) {
        orders_in_progress_by_pk(id: $id) {
          id status content user_id
        }
      }`,
      { id: orderId },
    );
    return data?.orders_in_progress_by_pk || null;
  } catch {
    return null;
  }
}

export async function handleEmailSendRoute(request, env, jsonResponse) {
  if (!isSameOriginRequest(request)) {
    return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
  }

  const ip = getClientIp(request);
  const ipLimit = checkRateLimit(`email:ip:${ip}`, {
    maxRequests: 10,
    windowMs: 60_000,
  });
  if (!ipLimit.allowed) {
    return jsonResponse(
      {
        error: "Rate limit exceeded",
        retryAfterSec: ipLimit.retryAfterSec,
      },
      429,
    );
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  const template = String(body.template || "").trim();
  if (!ALLOWED_TEMPLATES.includes(template)) {
    return jsonResponse(
      {
        error: "Unsupported email template",
        allowedTemplates: ALLOWED_TEMPLATES,
      },
      400,
    );
  }

  if (PRIVILEGED_TEMPLATES.has(template)) {
    const auth = await requirePrivilegedUser(request, env);
    if (auth?.response) return auth.response;
    if (!auth?.user) {
      return jsonResponse({ error: "Admin access required" }, 403);
    }
  }

  const recipient = validateEmailAddress(body.to);
  if (!recipient) {
    return jsonResponse({ error: "Invalid recipient email address" }, 400);
  }

  let templateData =
    body.data && typeof body.data === "object" ? { ...body.data } : {};

  if (
    (template === "order_confirmation" || template === "order_status_update") &&
    (body.orderId || templateData.orderId)
  ) {
    const dbOrder = await lookupOrderInNhost(
      body.orderId || templateData.orderId,
      env,
    );
    if (dbOrder?.content) {
      const content = dbOrder.content;
      templateData = {
        ...templateData,
        orderId: dbOrder.id,
        orderNumber: content.orderNumber || templateData.orderNumber || dbOrder.id,
        total:
          content.finalTotal != null
            ? `€${Number(content.finalTotal).toFixed(2)}`
            : templateData.total,
        status: dbOrder.status || templateData.status,
      };
    }
  }

  if (PUBLIC_AUTH_TEMPLATES.has(template)) {
    const code = String(templateData.code || "").trim();
    if (!/^\d{6}$/.test(code)) {
      return jsonResponse(
        { error: "Valid 6-digit verification code is required" },
        400,
      );
    }
  }

  if (template === "registration_verification") {
    const dailyLimit = await reserveRegistrationCodeSend(recipient, env);
    if (dailyLimit.error) {
      return jsonResponse({ error: dailyLimit.error }, 503);
    }
    if (!dailyLimit.allowed) {
      return jsonResponse(
        {
          error: "EMAIL_CODE_DAILY_LIMIT",
          retryAfterSec: dailyLimit.retryAfterSec,
        },
        429,
      );
    }
  }

  const recipientLimit = checkRateLimit(`email:to:${recipient}:${template}`, {
    maxRequests: PUBLIC_AUTH_TEMPLATES.has(template) ? 3 : 10,
    windowMs: 300_000,
  });
  if (!recipientLimit.allowed) {
    return jsonResponse(
      {
        error: "Too many emails to this recipient; please wait before retrying",
        retryAfterSec: recipientLimit.retryAfterSec,
      },
      429,
    );
  }

  const result = await sendEmailJsEmail({
    to: recipient,
    template,
    data: templateData,
    replyTo: body.replyTo,
    env,
  });

  if (!result.success) {
    return jsonResponse(
      { success: false, error: result.error, result },
      result.statusCode || 500,
    );
  }

  return jsonResponse({ success: true, result }, 200);
}

export async function handleEmailTestRoute(request, env, jsonResponse) {
  if (!isSameOriginRequest(request)) {
    return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
  }

  const auth = await requirePrivilegedUser(request, env);
  if (auth?.response) return auth.response;
  if (!auth?.user) {
    return jsonResponse({ error: "Admin access required" }, 403);
  }

  const ip = getClientIp(request);
  const ipLimit = checkRateLimit(`email:test:${ip}`, {
    maxRequests: 5,
    windowMs: 60_000,
  });
  if (!ipLimit.allowed) {
    return jsonResponse(
      { error: "Rate limit exceeded", retryAfterSec: ipLimit.retryAfterSec },
      429,
    );
  }

  const body = await request.json().catch(() => ({}));
  const requestedTo = validateEmailAddress(
    body?.to || env?.SUPPORT_EMAIL || globalThis.process?.env?.SUPPORT_EMAIL,
  );
  if (!requestedTo) {
    return jsonResponse(
      { error: "Valid recipient email address or SUPPORT_EMAIL is required" },
      400,
    );
  }

  const template = ALLOWED_TEMPLATES.includes(body?.template)
    ? body.template
    : "admin_notification";
  const data =
    body?.data && typeof body.data === "object"
      ? body.data
      : {
          eventTitle: "EmailJS Integration Test",
          summary: "Test dispatch from Litera Bookstore.",
        };

  const result = await sendEmailJsEmail({
    to: requestedTo,
    template,
    data,
    env,
  });

  if (!result.success) {
    return jsonResponse(
      { success: false, error: result.error, result },
      result.statusCode || 500,
    );
  }
  return jsonResponse({ success: true, result }, 200);
}
