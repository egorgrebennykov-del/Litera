import { getAllUsers, resolveUserRoles, isPrivileged } from "./auth.js";
import { restUrl } from "./restBase.js";
import { pruneExpiredMessages } from "./messageRetention.js";

const TABLE_URL = restUrl("inquiries");

const DEFAULT_ADMIN_FALLBACK = {
  id: "litera_admin_default",
  firstName: "Администратор",
  lastName: "Litera",
  email: "litera.eu@gmail.com",
};

async function dispatchGuestEmailViaApi({
  to,
  userName = "Читатель",
  adminName = "Администратор Litera",
  subject = "Ответ от службы поддержки Litera",
  text = "",
}) {
  const cleanTo = String(to || "").trim().toLowerCase();
  const mailRes = await fetch("/api/email/send", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      to: cleanTo,
      template: "inquiry_reply",
      data: {
        userName: String(userName || "Читатель").trim(),
        adminName: String(adminName || "Администратор Litera").trim(),
        subject: String(subject || "Ответ от службы поддержки Litera").trim(),
        text: String(text || "").trim(),
        language: "ru",
      },
    }),
  });
  const json = await mailRes.json().catch(() => ({}));
  if (mailRes.ok) {
    return json;
  }
  return {
    error: json?.message || json?.error || "Email delivery failed",
  };
}

export async function getCandidateAdmins() {
  const allUsers = await getAllUsers();
  const admins = allUsers.filter((u) => resolveUserRoles(u).includes("admin"));

  if (admins.length > 0) {
    return admins;
  }

  const privileged = allUsers.filter((u) => isPrivileged(u));
  if (privileged.length > 0) {
    return privileged;
  }

  return [{ ...DEFAULT_ADMIN_FALLBACK }];
}

export function selectBalancedAdmin(
  admins,
  inquiries = [],
  { excludeUserId = null } = {},
) {
  if (!Array.isArray(admins) || admins.length === 0) {
    return { ...DEFAULT_ADMIN_FALLBACK };
  }

  let pool = admins.filter((a) => a && a.id);
  if (pool.length === 0) {
    return { ...DEFAULT_ADMIN_FALLBACK };
  }

  if (excludeUserId && pool.length > 1) {
    const filtered = pool.filter((a) => a.id !== excludeUserId);
    if (filtered.length > 0) pool = filtered;
  }

  if (pool.length === 1) return pool[0];

  const stats = new Map();
  for (const admin of pool) {
    stats.set(admin.id, { count: 0, lastAssignedAt: "" });
  }

  if (Array.isArray(inquiries)) {
    for (const inq of inquiries) {
      const info = inq?.interlocutors_info;
      const aid = info?.adminId;
      if (!aid || !stats.has(aid)) continue;

      const entry = stats.get(aid);
      entry.count += 1;
      const ts = String(info?.assignedAt || inq?.created_at || "");
      if (ts && (!entry.lastAssignedAt || ts > entry.lastAssignedAt)) {
        entry.lastAssignedAt = ts;
      }
    }
  }

  const sorted = [...pool].sort((a, b) => {
    const sa = stats.get(a.id);
    const sb = stats.get(b.id);
    if (sa.count !== sb.count) return sa.count - sb.count;
    if (sa.lastAssignedAt !== sb.lastAssignedAt) {
      if (!sa.lastAssignedAt) return -1;
      if (!sb.lastAssignedAt) return 1;
      return sa.lastAssignedAt.localeCompare(sb.lastAssignedAt);
    }
    return String(a.id).localeCompare(String(b.id));
  });

  return sorted[0];
}

export async function assignAdminForNewInquiry({ excludeUserId = null } = {}) {
  try {
    const admins = await getCandidateAdmins();
    if (!admins || admins.length === 0) return { ...DEFAULT_ADMIN_FALLBACK };
    if (admins.length === 1) return admins[0];

    const res = await fetch(
      `${TABLE_URL}?select=interlocutors_info,created_at`,
      { credentials: "same-origin" },
    );
    if (res.ok) {
      const list = await res.json();
      return selectBalancedAdmin(admins, Array.isArray(list) ? list : [], {
        excludeUserId,
      });
    }
    return selectBalancedAdmin(admins, [], { excludeUserId });
  } catch (err) {
    console.warn("Error calculating admin load balance:", err);
    return { ...DEFAULT_ADMIN_FALLBACK };
  }
}

export function sanitizeInquiryRetention(inquiry) {
  if (!inquiry || !Array.isArray(inquiry.chat)) return inquiry;
  const { messages } = pruneExpiredMessages(inquiry.chat);
  return { ...inquiry, chat: messages };
}

export async function fetchInquiryById(inquiryId) {
  if (!inquiryId) return null;
  try {
    const supRes = await fetch(
      `/api/support/inquiry?id=${encodeURIComponent(inquiryId)}`,
      { credentials: "same-origin" },
    );
    if (supRes.ok) {
      const supJson = await supRes.json().catch(() => null);
      if (supJson?.inquiry) return sanitizeInquiryRetention(supJson.inquiry);
    }
  } catch {
    // fallback for admins below
  }

  try {
    const res = await fetch(
      `${TABLE_URL}?select=id,created_at,interlocutors_info,chat,notifications_admin,notifications_user&id=eq.${encodeURIComponent(inquiryId)}&limit=1`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return null;
    const rows = await res.json();
    return rows?.[0] ? sanitizeInquiryRetention(rows[0]) : null;
  } catch {
    return null;
  }
}

export async function fetchUserInquiry() {
  try {
    const supRes = await fetch("/api/support/inquiry", {
      credentials: "same-origin",
    });
    if (!supRes.ok) return null;
    const supJson = await supRes.json().catch(() => null);
    return supJson?.inquiry ? sanitizeInquiryRetention(supJson.inquiry) : null;
  } catch (err) {
    console.warn("Error fetching user inquiry:", err);
    return null;
  }
}

export async function getOrCreateInquiry({
  user = null,
  guestEmail = null,
  guestName = "Гость",
}) {
  const cleanGuestEmail = (user?.email || guestEmail || "")
    .trim()
    .toLowerCase();
  const cleanGuestName = user
    ? `${user.firstName || ""} ${user.lastName || ""}`.trim() ||
      user.email ||
      "Пользователь"
    : guestName;

  if (!user?.id && !cleanGuestEmail) {
    throw new Error("Пожалуйста, укажите ваш email для связи с администратором");
  }

  const supRes = await fetch("/api/support/inquiry", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      guestEmail: cleanGuestEmail,
      guestName: cleanGuestName,
    }),
  });
  const supJson = await supRes.json().catch(() => null);
  if (!supRes.ok || !supJson?.inquiry) {
    throw new Error(supJson?.error || "Failed to create inquiry");
  }
  return sanitizeInquiryRetention(supJson.inquiry);
}

export async function filterInquiryMessage({ text, language = "ru" }) {
  if (!text || !text.trim()) {
    return {
      allowed: false,
      reason:
        language === "ru"
          ? "Сообщение не может быть пустым."
          : "Message cannot be empty.",
    };
  }

  try {
    const res = await fetch("/api/filter-inquiry-message", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text.trim(), language }),
    });

    if (res.ok) {
      return await res.json();
    }
  } catch (err) {
    console.warn("AI inquiry filter network error:", err);
  }

  return { allowed: true };
}

export async function sendInquiryMessage({
  inquiryId,
  text,
  sender = "user",
  senderUser = null,
  language = "ru",
}) {
  if (!inquiryId || !text?.trim()) {
    throw new Error("Не указан ID диалога или текст сообщения");
  }

  const cleanText = text.trim();

  if (sender === "user") {
    const supRes = await fetch("/api/support/inquiry/message", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inquiryId,
        text: cleanText,
        language,
      }),
    });
    const supJson = await supRes.json().catch(() => null);
    if (!supRes.ok || !supJson?.inquiry) {
      throw new Error(
        supJson?.error ||
          "Сообщение отклонено: администратор принимает сообщения только по вопросам книг, работы магазина или сотрудничества.",
      );
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("litera-inquiries-updated"));
    }
    return { ...sanitizeInquiryRetention(supJson.inquiry), emailResult: null };
  }

  // Admin message flow via privileged REST endpoint
  let inquiry = await fetchInquiryById(inquiryId);
  if (!inquiry) {
    await new Promise((r) => setTimeout(r, 400));
    inquiry = await fetchInquiryById(inquiryId);
  }

  if (!inquiry) {
    throw new Error("Диалог не найден. Попробуйте обновить страницу.");
  }

  const info = inquiry.interlocutors_info || {};
  if (
    info.adminId &&
    senderUser?.id &&
    info.adminId !== senderUser.id
  ) {
    throw new Error(
      "Доступ запрещён: этот диалог закреплён за другим ответственным администратором.",
    );
  }

  const isGuest = Boolean(info.isGuest);
  const currentChat = pruneExpiredMessages(
    Array.isArray(inquiry.chat) ? inquiry.chat : [],
  ).messages;

  const senderName = senderUser
    ? `${senderUser.firstName || ""} ${senderUser.lastName || ""}`.trim() ||
      senderUser.email
    : info.adminName || "Администратор";

  const newMsg = {
    id: `msg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    sender: "admin",
    senderId: senderUser?.id || null,
    senderName,
    text: cleanText,
    timestamp: new Date().toISOString(),
    deliveredViaEmail: isGuest,
  };

  const updatedChat = [...currentChat, newMsg];
  const updatePayload = {
    chat: updatedChat,
    notifications_user: (inquiry.notifications_user || 0) + 1,
  };

  const patchRes = await fetch(
    `${TABLE_URL}?id=eq.${encodeURIComponent(inquiryId)}`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify(updatePayload),
    },
  );
  if (!patchRes.ok) {
    const errData = await patchRes.json().catch(() => null);
    throw new Error(errData?.error || "Не удалось отправить сообщение на сервер");
  }
  const patched = await patchRes.json().catch(() => null);
  const updatedRow = Array.isArray(patched) ? patched[0] : null;

  let emailDeliveryResult = null;
  if (isGuest && info.userEmail) {
    try {
      emailDeliveryResult = await dispatchGuestEmailViaApi({
        to: info.userEmail,
        userName: info.userName || "Уважаемый гость",
        adminName: senderName,
        subject: "Ответ от службы поддержки Litera",
        text: cleanText,
      });
    } catch (mailErr) {
      console.warn("Failed to dispatch email to guest:", mailErr);
      emailDeliveryResult = { error: mailErr.message };
    }
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("litera-inquiries-updated"));
  }

  const resultObj = updatedRow || { ...inquiry, ...updatePayload };
  return {
    ...resultObj,
    emailResult: emailDeliveryResult,
  };
}

export async function transferInquiryAdmin({
  inquiryId,
  toAdminId,
  toAdminName,
  toAdminEmail = "",
  reason = "",
  fromAdminUser = null,
}) {
  if (!inquiryId || !toAdminId) {
    throw new Error("Не указан ID диалога или администратора");
  }

  const inquiry = await fetchInquiryById(inquiryId);
  if (!inquiry) {
    throw new Error("Диалог не найден");
  }

  const info = inquiry.interlocutors_info || {};
  const fromAdminId = fromAdminUser?.id || info.adminId || "admin";
  const fromAdminName =
    (fromAdminUser
      ? `${fromAdminUser.firstName || ""} ${fromAdminUser.lastName || ""}`.trim() ||
        fromAdminUser.email
      : null) ||
    info.adminName ||
    "Администратор";

  const transferTimestamp = new Date().toISOString();
  const transferEntry = {
    id: `tr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
    fromAdminId,
    fromAdminName,
    toAdminId,
    toAdminName: toAdminName || "Администратор",
    toAdminEmail: toAdminEmail || "",
    reason: (reason || "").trim(),
    timestamp: transferTimestamp,
  };

  const currentHistory = Array.isArray(info.transferHistory)
    ? info.transferHistory
    : [];
  const updatedInfo = {
    ...info,
    adminId: toAdminId,
    adminName: toAdminName || "Администратор",
    adminEmail: toAdminEmail || info.adminEmail || "",
    transferHistory: [...currentHistory, transferEntry],
  };

  const cleanReason = (reason || "").trim();
  const systemText = cleanReason
    ? `Диалог передан: ${fromAdminName} → ${toAdminName}. Причина: ${cleanReason}`
    : `Диалог передан: ${fromAdminName} → ${toAdminName}`;

  const currentChat = Array.isArray(inquiry.chat) ? inquiry.chat : [];
  const updatedChat = [
    ...currentChat,
    {
      id: `sys_tr_${Date.now()}`,
      sender: "system",
      text: systemText,
      timestamp: transferTimestamp,
    },
  ];

  const patchRes = await fetch(
    `${TABLE_URL}?id=eq.${encodeURIComponent(inquiryId)}`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify({
        interlocutors_info: updatedInfo,
        chat: updatedChat,
        notifications_admin: (inquiry.notifications_admin || 0) + 1,
        notifications_user: (inquiry.notifications_user || 0) + 1,
      }),
    },
  );
  if (!patchRes.ok) {
    throw new Error("Не удалось сохранить передачу диалога");
  }
  const patched = await patchRes.json().catch(() => null);
  const updatedRow = Array.isArray(patched) ? patched[0] : null;

  if (info.isGuest && info.userEmail) {
    dispatchGuestEmailViaApi({
      to: info.userEmail,
      userName: info.userName || "Уважаемый гость",
      adminName: toAdminName || "Администратор",
      subject: "Ответ от службы поддержки Litera",
      text: `Ваше обращение в службу поддержки передано специалисту: ${toAdminName}.${cleanReason ? ` Причина: ${cleanReason}` : ""}`,
    }).catch(() => {});
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("litera-inquiries-updated"));
  }

  return (
    updatedRow || {
      ...inquiry,
      interlocutors_info: updatedInfo,
      chat: updatedChat,
    }
  );
}

export async function markInquiryReadByUser(inquiryId) {
  if (!inquiryId) return;
  try {
    await fetch("/api/support/inquiry/read", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inquiryId }),
    });
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("litera-inquiries-updated"));
    }
  } catch (err) {
    console.warn("Error marking inquiry read by user:", err);
  }
}

export async function markInquiryReadByAdmin(inquiryId) {
  if (!inquiryId) return;
  try {
    await fetch(`${TABLE_URL}?id=eq.${encodeURIComponent(inquiryId)}`, {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ notifications_admin: 0 }),
    });
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("litera-inquiries-updated"));
    }
  } catch (err) {
    console.warn("Error marking inquiry read by admin:", err);
  }
}

export async function fetchAllInquiries(adminId = null) {
  if (!adminId) return [];
  try {
    const res = await fetch(
      `${TABLE_URL}?select=id,created_at,interlocutors_info,chat,notifications_admin,notifications_user&order=created_at.desc`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list)
      ? list
          .filter((i) => i.interlocutors_info?.adminId === adminId)
          .map((i) => sanitizeInquiryRetention(i))
      : [];
  } catch (err) {
    console.warn("Error fetching admin inquiries:", err);
    return [];
  }
}

export async function fetchAdminUnreadCount(adminId = null) {
  if (!adminId) return 0;
  try {
    const res = await fetch(
      `${TABLE_URL}?select=notifications_admin,interlocutors_info`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return 0;
    const list = await res.json();
    if (!Array.isArray(list)) return 0;

    return list
      .filter((i) => i.interlocutors_info?.adminId === adminId)
      .reduce((acc, inq) => acc + (Number(inq.notifications_admin) || 0), 0);
  } catch (err) {
    console.warn("Error fetching admin unread count:", err);
    return 0;
  }
}
