import { isSameOriginRequest } from "./sameOrigin.js";
import { hasuraGraphQL, resolveNhostConfig } from "./hasuraProxy.js";
import {
  getVerifiedSession,
  normalizeUserRoles,
  parseCookieHeaderValue,
} from "./authGuard.js";
import { pruneExpiredMessages } from "../utils/messageRetention.js";
import { filterInquiryMessageWithAI } from "./literaAssistantService.js";

const SUPPORT_COOKIE_NAME = "litera_support_inq";
const DEFAULT_ADMIN_FALLBACK = {
  id: "litera_admin_default",
  firstName: "Администратор",
  lastName: "Litera",
  email: "litera.eu@gmail.com",
};

function getSupportSecret(env) {
  const { adminSecret } = resolveNhostConfig(env);
  const procEnv =
    typeof globalThis !== "undefined" && globalThis.process?.env
      ? globalThis.process.env
      : {};
  return (
    String(
      env?.SESSION_SECRET ||
        procEnv.SESSION_SECRET ||
        adminSecret ||
        "",
    ).trim() || "litera-support"
  );
}

async function signInquiryToken(inqId, env) {
  const secret = getSupportSecret(env);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`sup:${inqId}`),
  );
  const hex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${inqId}.${hex}`;
}

async function verifyInquiryToken(rawCookie, env) {
  if (!rawCookie || !rawCookie.includes(".")) return null;
  const [inqId, sig] = rawCookie.split(".");
  if (!inqId || !sig) return null;
  const expected = await signInquiryToken(inqId, env);
  return expected === `${inqId}.${sig}` ? inqId : null;
}

function buildSupportCookie(token, isHttps = false) {
  return `${SUPPORT_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? "; Secure" : ""}`;
}

async function pickBalancedAdmin(env, allInquiries, excludeUserId = null) {
  try {
    const usersData = await hasuraGraphQL(
      env,
      `query SupportAdmins {
        app_users(order_by: { created_at: asc }) {
          id created_at firstName lastName email status role
        }
      }`,
    );
    const list = Array.isArray(usersData?.app_users) ? usersData.app_users : [];
    const mapped = list.map((u) => ({
      ...u,
      roles: normalizeUserRoles({ status: u.status, role: u.role }),
    }));
    let pool = mapped.filter((u) => u.roles.includes("admin"));
    if (pool.length === 0) {
      pool = mapped.filter(
        (u) =>
          u.status === "privileged" ||
          u.roles.some((r) => r === "admin" || r === "developer" || r === "vip"),
      );
    }
    if (excludeUserId && pool.length > 1) {
      const filtered = pool.filter((a) => String(a.id) !== String(excludeUserId));
      if (filtered.length > 0) pool = filtered;
    }
    if (pool.length === 0) return DEFAULT_ADMIN_FALLBACK;
    if (pool.length === 1) return pool[0];

    const stats = new Map();
    for (const a of pool) {
      stats.set(String(a.id), { count: 0, lastAssignedAt: "" });
    }
    for (const inq of allInquiries || []) {
      const info = inq?.interlocutors_info || {};
      const aid = info.adminId ? String(info.adminId) : "";
      if (!aid || !stats.has(aid)) continue;
      const entry = stats.get(aid);
      entry.count += 1;
      const ts = String(info.assignedAt || inq.created_at || "");
      if (ts && (!entry.lastAssignedAt || ts > entry.lastAssignedAt)) {
        entry.lastAssignedAt = ts;
      }
    }

    pool.sort((a, b) => {
      const sa = stats.get(String(a.id));
      const sb = stats.get(String(b.id));
      if (sa.count !== sb.count) return sa.count - sb.count;
      if (sa.lastAssignedAt !== sb.lastAssignedAt) {
        if (!sa.lastAssignedAt) return -1;
        if (!sb.lastAssignedAt) return 1;
        return sa.lastAssignedAt.localeCompare(sb.lastAssignedAt);
      }
      return String(a.id).localeCompare(String(b.id));
    });
    return pool[0];
  } catch {
    return DEFAULT_ADMIN_FALLBACK;
  }
}

function sanitizeInquiry(inquiry) {
  if (!inquiry) return null;
  const pruned = pruneExpiredMessages(
    Array.isArray(inquiry.chat) ? inquiry.chat : [],
  );
  return { ...inquiry, chat: pruned.messages };
}

export async function handleSupportRoute(request, env, urlObj, jsonResponse) {
  const { pathname } = urlObj;
  const method = request.method.toUpperCase();

  if (!pathname.startsWith("/api/support/inquiry")) {
    return null;
  }

  if (method === "POST" && !isSameOriginRequest(request)) {
    return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
  }

  const { graphqlUrl, adminSecret } = resolveNhostConfig(env);
  if (!graphqlUrl || !adminSecret) {
    return jsonResponse(
      { error: "Support service is temporarily unavailable" },
      503,
    );
  }

  try {
    const session = await getVerifiedSession(request, env);
    const cookieToken = parseCookieHeaderValue(
      request.headers.get("Cookie") || "",
      SUPPORT_COOKIE_NAME,
    );
    const verifiedCookieInqId = await verifyInquiryToken(cookieToken, env);
    const isHttps = urlObj.protocol === "https:";

    const resolveCallerInquiry = async (requestedId = "") => {
      const targetId =
        verifiedCookieInqId &&
        (!requestedId || requestedId === verifiedCookieInqId)
          ? verifiedCookieInqId
          : null;

      if (targetId) {
        const d = await hasuraGraphQL(
          env,
          `query GetSupportInq($id: uuid!) {
            inquiries_by_pk(id: $id) {
              id created_at interlocutors_info chat notifications_admin notifications_user
            }
          }`,
          { id: targetId },
        );
        if (d?.inquiries_by_pk) return sanitizeInquiry(d.inquiries_by_pk);
      }

      if (session?.uid) {
        const d = await hasuraGraphQL(
          env,
          `query ListMyInq {
            inquiries(order_by: { created_at: desc }, limit: 200) {
              id created_at interlocutors_info chat notifications_admin notifications_user
            }
          }`,
        );
        const rows = Array.isArray(d?.inquiries) ? d.inquiries : [];
        const found = rows.find((row) => {
          const info = row?.interlocutors_info || {};
          if (requestedId && String(row.id) !== String(requestedId)) return false;
          return (
            (info.userId && String(info.userId) === String(session.uid)) ||
            (session.email &&
              info.userEmail &&
              String(info.userEmail).toLowerCase() ===
                String(session.email).toLowerCase())
          );
        });
        if (found) return sanitizeInquiry(found);
      }

      return null;
    };

    if (method === "POST" && pathname === "/api/support/inquiry") {
      const body = await request.json().catch(() => ({}));
      const guestEmail = String(body?.guestEmail || "").trim().toLowerCase();
      const guestName = String(body?.guestName || "").trim() || "Гость";

      const userId = session?.uid || null;
      const userEmail = (session?.email || guestEmail || "")
        .trim()
        .toLowerCase();
      const userName = session
        ? `${session.firstName || ""} ${session.lastName || ""}`.trim() ||
          session.email ||
          "Пользователь"
        : guestName;

      if (!userId && !userEmail) {
        return jsonResponse(
          { error: "Пожалуйста, укажите ваш email для связи с администратором" },
          400,
        );
      }

      const listData = await hasuraGraphQL(
        env,
        `query FindSupportInq {
          inquiries(order_by: { created_at: desc }, limit: 200) {
            id created_at interlocutors_info chat notifications_admin notifications_user
          }
        }`,
      );
      const allInqs = Array.isArray(listData?.inquiries) ? listData.inquiries : [];
      let inquiry =
        allInqs.find((row) => {
          const info = row?.interlocutors_info || {};
          if (userId && info.userId && String(info.userId) === String(userId)) {
            return true;
          }
          if (
            !userId &&
            userEmail &&
            info.userEmail &&
            String(info.userEmail).toLowerCase() === userEmail
          ) {
            return true;
          }
          return false;
        }) || null;

      if (!inquiry) {
        const assignedAdmin = await pickBalancedAdmin(env, allInqs, userId);
        const adminName =
          `${assignedAdmin.firstName || ""} ${assignedAdmin.lastName || ""}`.trim() ||
          assignedAdmin.email ||
          "Администратор";

        const ins = await hasuraGraphQL(
          env,
          `mutation CreateSupportInq($obj: inquiries_insert_input!) {
            insert_inquiries_one(object: $obj) {
              id created_at interlocutors_info chat notifications_admin notifications_user
            }
          }`,
          {
            obj: {
              interlocutors_info: {
                userId: userId || null,
                userName,
                userEmail:
                  userEmail || `user_${String(userId).slice(0, 8)}@litera.customer`,
                isGuest: !userId,
                adminId: assignedAdmin.id,
                adminName,
                adminEmail: assignedAdmin.email || "",
                assignedAt: new Date().toISOString(),
              },
              chat: [],
              notifications_admin: 0,
              notifications_user: 0,
            },
          },
        );
        inquiry = ins?.insert_inquiries_one || null;
      }

      if (!inquiry) {
        return jsonResponse(
          { error: "Could not initialize support conversation" },
          502,
        );
      }

      const sanitized = sanitizeInquiry(inquiry);
      const token = await signInquiryToken(sanitized.id, env);
      const res = jsonResponse({ ok: true, inquiry: sanitized }, 200);
      const headers = new Headers(res.headers);
      headers.append("Set-Cookie", buildSupportCookie(token, isHttps));
      headers.set("Cache-Control", "private, no-store");
      return new Response(res.body, { status: 200, headers });
    }

    if (method === "GET" && pathname === "/api/support/inquiry") {
      const reqId = urlObj.searchParams.get("id") || "";
      const inquiry = await resolveCallerInquiry(reqId);
      if (!inquiry) {
        return jsonResponse({ ok: false, error: "Conversation not found" }, 404);
      }
      const res = jsonResponse({ ok: true, inquiry }, 200);
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "private, no-store");
      return new Response(res.body, { status: 200, headers });
    }

    if (method === "POST" && pathname === "/api/support/inquiry/message") {
      const body = await request.json().catch(() => ({}));
      const cleanText = String(body?.text || "").trim();
      const langKey = String(body?.language || body?.clientLanguage || "ru")
        .toLowerCase()
        .slice(0, 2);

      if (!cleanText) {
        return jsonResponse(
          {
            error:
              langKey === "en"
                ? "Message cannot be empty"
                : "Сообщение не может быть пустым",
          },
          400,
        );
      }

      const moderation = await filterInquiryMessageWithAI({
        text: cleanText,
        language: langKey,
      });
      if (!moderation?.allowed) {
        return jsonResponse(
          {
            error:
              moderation?.reason ||
              (langKey === "en"
                ? "Please keep the conversation polite."
                : "Пожалуйста, соблюдайте деловую этику в обращении."),
            redirectToLitera: Boolean(moderation?.redirectToLitera),
          },
          400,
        );
      }

      const inquiry = await resolveCallerInquiry(String(body?.inquiryId || ""));
      if (!inquiry) {
        return jsonResponse(
          {
            error:
              langKey === "en"
                ? "Conversation not found. Please refresh the page."
                : "Диалог не найден. Попробуйте обновить страницу.",
          },
          404,
        );
      }

      const info = inquiry.interlocutors_info || {};
      const currentChat = pruneExpiredMessages(
        Array.isArray(inquiry.chat) ? inquiry.chat : [],
      ).messages;

      const senderName = session
        ? `${session.firstName || ""} ${session.lastName || ""}`.trim() ||
          session.email ||
          info.userName ||
          "Пользователь"
        : info.userName || "Гость";

      const newMsg = {
        id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        sender: "user",
        senderId: session?.uid || null,
        senderName,
        text: cleanText,
        timestamp: new Date().toISOString(),
        deliveredViaEmail: false,
      };

      const updatedChat = [...currentChat, newMsg];
      const upd = await hasuraGraphQL(
        env,
        `mutation AppendSupportMsg($id: uuid!, $chat: json!, $nAdmin: smallint!) {
          update_inquiries_by_pk(
            pk_columns: { id: $id }
            _set: { chat: $chat, notifications_admin: $nAdmin }
          ) {
            id created_at interlocutors_info chat notifications_admin notifications_user
          }
        }`,
        {
          id: inquiry.id,
          chat: updatedChat,
          nAdmin: Number(inquiry.notifications_admin || 0) + 1,
        },
      );

      const saved = upd?.update_inquiries_by_pk;
      if (!saved) {
        return jsonResponse({ error: "Could not save support message" }, 502);
      }
      return jsonResponse({ ok: true, inquiry: saved, message: newMsg }, 200);
    }

    if (method === "POST" && pathname === "/api/support/inquiry/read") {
      const body = await request.json().catch(() => ({}));
      const inquiry = await resolveCallerInquiry(String(body?.inquiryId || ""));
      if (!inquiry) return jsonResponse({ ok: true }, 200);
      await hasuraGraphQL(
        env,
        `mutation MarkSupportRead($id: uuid!) {
          update_inquiries_by_pk(
            pk_columns: { id: $id }
            _set: { notifications_user: 0 }
          ) {
            id
          }
        }`,
        { id: inquiry.id },
      );
      return jsonResponse({ ok: true }, 200);
    }
  } catch (err) {
    return jsonResponse(
      { error: err?.message || "Support chat error" },
      500,
    );
  }

  return jsonResponse({ error: "Not found" }, 404);
}
