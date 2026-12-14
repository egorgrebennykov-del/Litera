import workerEnv from "./workerEnv.js";

/**
 * Centralized EmailJS (+ Resend fallback) service for Litera Bookstore.
 * Used exclusively from server routes / Cloudflare Workers; validates
 * recipients and templates and provides sliding-window rate limiting.
 */

export const EMAILJS_API_URL = "https://api.emailjs.com/api/v1.0/email/send";
export const RESEND_API_URL = "https://api.resend.com/emails";
export const DEFAULT_EMAIL_REPLY_TO = "litera.eu@gmail.com";
export const SITE_BASE_URL = "https://litera.egor-grebennykov.workers.dev";

export const ALLOWED_TEMPLATES = Object.freeze([
  "registration_verification",
  "password_recovery",
  "order_confirmation",
  "order_status_update",
  "admin_notification",
  "inquiry_reply",
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const rateBuckets = new Map();

export function checkRateLimit(
  key,
  { maxRequests = 5, windowMs = 60_000 } = {},
) {
  const now = Date.now();
  const bucketKey = String(key || "global");
  const hits = (rateBuckets.get(bucketKey) || []).filter(
    (ts) => now - ts < windowMs,
  );
  if (hits.length >= maxRequests) {
    const oldest = hits[0];
    const retryAfterSec = Math.max(
      1,
      Math.ceil((windowMs - (now - oldest)) / 1000),
    );
    return { allowed: false, remaining: 0, retryAfterSec };
  }
  hits.push(now);
  rateBuckets.set(bucketKey, hits);
  return {
    allowed: true,
    remaining: maxRequests - hits.length,
    retryAfterSec: 0,
  };
}

export function resetRateLimitsForTests() {
  rateBuckets.clear();
}

export function validateEmailAddress(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized || normalized.length > 254 || !EMAIL_RE.test(normalized)) {
    return null;
  }
  return normalized;
}

function getSetting(env, ...keys) {
  for (const key of keys) {
    const fromEnv =
      env && Object.prototype.hasOwnProperty.call(env, key)
        ? String(env[key] ?? "").trim()
        : undefined;
    if (fromEnv !== undefined) {
      if (fromEnv && !fromEnv.includes("{{")) return fromEnv;
      continue;
    }
    const fromWorker = String(workerEnv?.[key] || "").trim();
    if (fromWorker && !fromWorker.includes("{{")) return fromWorker;
    const fromProc = String(globalThis.process?.env?.[key] || "").trim();
    if (fromProc && !fromProc.includes("{{")) return fromProc;
  }
  return "";
}

export function getEmailJsConfig(env = null) {
  return {
    serviceId: getSetting(
      env,
      "EMAILJS_SERVICE_ID",
      "VITE_EMAILJS_SERVICE_ID",
    ),
    templateId: getSetting(
      env,
      "EMAILJS_TEMPLATE_ID",
      "VITE_EMAILJS_TEMPLATE_ID",
    ),
    publicKey: getSetting(env, "EMAILJS_PUBLIC_KEY", "VITE_EMAILJS_PUBLIC_KEY"),
    privateKey: getSetting(env, "EMAILJS_PRIVATE_KEY"),
    resendApiKey: getSetting(env, "RESEND_API_KEY"),
    resendFrom: getSetting(env, "RESEND_FROM") || "Litera Support <onboarding@resend.dev>",
    replyTo:
      getSetting(
        env,
        "EMAILJS_REPLY_TO",
        "RESEND_REPLY_TO",
        "SUPPORT_EMAIL",
      ) || DEFAULT_EMAIL_REPLY_TO,
  };
}

export function isEmailJsConfigured(env = null) {
  const cfg = getEmailJsConfig(env);
  return Boolean(
    (cfg.serviceId && cfg.templateId && cfg.publicKey) || cfg.resendApiKey,
  );
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderVerificationMessage(text, code) {
  const [beforeCode, ...afterCodeParts] = String(text).split(String(code));
  return [
    escapeHtml(beforeCode).replace(/\n/g, "<br>"),
    `<div style="margin:22px 0;padding:16px;text-align:center;background:#eef2ff;border:1.5px solid #4d62f0;border-radius:10px;color:#312e81;font-size:30px;font-weight:700;letter-spacing:8px;-webkit-user-select:all;user-select:all;">${escapeHtml(code)}</div>`,
    escapeHtml(afterCodeParts.join(String(code))).replace(/\n/g, "<br>"),
  ].join("");
}

function wrapLiteraLayout({ title, preheader, bodyHtml, lang = "ru" }) {
  const safeLang = escapeHtml(String(lang || "ru").slice(0, 5));
  return `<!DOCTYPE html>
<html lang="${safeLang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f6ff;color:#1e293b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <span style="display:none!important;opacity:0;color:transparent;height:0;width:0;overflow:hidden;">${escapeHtml(preheader || title)}</span>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f6ff;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background-color:#ffffff;border:1px solid #dbe4ff;border-radius:16px;overflow:hidden;box-shadow:0 12px 32px rgba(77,98,240,0.08);">
          <tr>
            <td style="padding:22px 28px;background:linear-gradient(135deg,#4d62f0 0%,#6c47ff 100%);color:#ffffff;">
              <a href="${SITE_BASE_URL}" style="text-decoration:none;color:#ffffff;display:inline-block;">
                <div style="font-size:22px;font-weight:800;letter-spacing:0.04em;line-height:1.15;">Litera</div>
                <div style="margin-top:4px;font-size:12px;opacity:0.9;letter-spacing:0.04em;">${safeLang === "ru" ? "Интернет-магазин книг" : "Online Bookstore"}</div>
              </a>
            </td>
          </tr>
          <tr>
            <td style="padding:26px 28px;font-size:15px;line-height:1.65;color:#1e293b;">
              ${bodyHtml}
            </td>
          </tr>
          <tr>
            <td align="center" style="padding:18px 24px;background-color:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">
              <div>© ${new Date().getFullYear()} <a href="${SITE_BASE_URL}" style="color:#4d62f0;text-decoration:none;font-weight:600;">Litera Bookstore</a></div>
              <div style="margin-top:4px;"><a href="mailto:${DEFAULT_EMAIL_REPLY_TO}" style="color:#4d62f0;text-decoration:none;">${DEFAULT_EMAIL_REPLY_TO}</a></div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function renderEmailTemplate(template, data = {}) {
  const isRu = String(data.language || "ru").toLowerCase().slice(0, 2) !== "en";
  switch (template) {
    case "registration_verification": {
      const code = String(data.code || "").trim();
      if (!/^\d{6}$/.test(code)) {
        throw new Error("Valid 6-digit verification code is required");
      }
      const firstName =
        String(data.firstName || "").trim() || (isRu ? "Читатель" : "Reader");
      const subject =
        String(data.subject || "").trim() ||
        (isRu
          ? `Код подтверждения регистрации Litera: ${code}`
          : `Litera Registration Verification Code: ${code}`);
      const text =
        String(data.text || "").trim() ||
        (isRu
          ? `Здравствуйте, ${firstName}!\n\nВаш 6-значный код для подтверждения электронной почты при регистрации в книжном магазине Litera:\n\n${code}\n\nВведите этот код на сайте, чтобы завершить создание аккаунта. Если письма нет во входящих, проверьте папку «Спам».`
          : `Hello, ${firstName}!\n\nYour 6-digit verification code to confirm your email on Litera bookstore is:\n\n${code}\n\nEnter this code on the website to complete your registration. If it is not in your inbox, check Spam or Junk.`);
      const html = wrapLiteraLayout({
        title: subject,
        preheader: subject,
        lang: isRu ? "ru" : "en",
        bodyHtml: `<h2 style="margin:0 0 12px;font-size:20px;color:#1e293b;">${escapeHtml(subject)}</h2><div>${renderVerificationMessage(text, code)}</div>`,
      });
      return { subject, html, text };
    }

    case "password_recovery": {
      const code = String(data.code || "").trim();
      if (!/^\d{6}$/.test(code)) {
        throw new Error("Valid 6-digit verification code is required");
      }
      const firstName =
        String(data.firstName || "").trim() || (isRu ? "Читатель" : "Reader");
      const subject =
        String(data.subject || "").trim() ||
        (isRu
          ? `Код для смены пароля Litera: ${code}`
          : `Litera Password Reset Code: ${code}`);
      const text =
        String(data.text || "").trim() ||
        (isRu
          ? `Здравствуйте, ${firstName}!\n\nВаш 6-значный код для восстановления и смены пароля в книжном магазине Litera:\n\n${code}\n\nВведите этот код в окне смены пароля и укажите новый пароль.`
          : `Hello, ${firstName}!\n\nYour 6-digit verification code to reset your password on Litera bookstore is:\n\n${code}\n\nEnter this code in the password reset window.`);
      const html = wrapLiteraLayout({
        title: subject,
        preheader: subject,
        lang: isRu ? "ru" : "en",
        bodyHtml: `<h2 style="margin:0 0 12px;font-size:20px;color:#1e293b;">${escapeHtml(subject)}</h2><div>${renderVerificationMessage(text, code)}</div>`,
      });
      return { subject, html, text };
    }

    case "order_confirmation": {
      const orderNum = String(data.orderNumber || data.orderId || "").trim();
      const customerName = String(data.customerName || "").trim();
      const total = String(data.total || "").trim();
      const orderUrl = String(
        data.orderUrl || `${SITE_BASE_URL}/orders/current`,
      ).trim();
      const items = Array.isArray(data.items) ? data.items : [];
      const subject = isRu
        ? `Litera — Заказ #${orderNum} оформлен`
        : `Litera — Order #${orderNum} confirmed`;
      const itemsHtml = items
        .map(
          (it) =>
            `<tr><td style="padding:6px 0;border-bottom:1px solid #e2e8f0;">${escapeHtml(it.name || it.title)} × ${Number(it.quantity || 1)}</td><td align="right" style="padding:6px 0;border-bottom:1px solid #e2e8f0;font-weight:600;">${escapeHtml(it.price || "")}</td></tr>`,
        )
        .join("");
      const html = wrapLiteraLayout({
        title: subject,
        preheader: subject,
        lang: isRu ? "ru" : "en",
        bodyHtml: `
          <h2 style="margin:0 0 10px;font-size:20px;color:#1e293b;">${isRu ? `Спасибо за заказ, ${escapeHtml(customerName || "Читатель")}!` : `Thank you for your order, ${escapeHtml(customerName || "Reader")}!`}</h2>
          <p style="margin:0 0 16px;color:#475569;">${isRu ? `Номер заказа: <strong>#${escapeHtml(orderNum)}</strong>` : `Order number: <strong>#${escapeHtml(orderNum)}</strong>`}</p>
          ${itemsHtml ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;margin-bottom:16px;">${itemsHtml}</table>` : ""}
          ${total ? `<p style="font-size:16px;font-weight:700;color:#4d62f0;margin:0 0 18px;">${isRu ? "Итого:" : "Total:"} ${escapeHtml(total)}</p>` : ""}
          <a href="${escapeHtml(orderUrl)}" style="display:inline-block;padding:11px 20px;background:#4d62f0;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">${isRu ? "Посмотреть заказ" : "View order"}</a>
        `,
      });
      const text = `${subject}\n${isRu ? "Итого:" : "Total:"} ${total}\n${orderUrl}`.trim();
      return { subject, html, text };
    }

    case "order_status_update": {
      const orderNum = String(data.orderNumber || data.orderId || "").trim();
      const status = String(data.status || "updated").trim();
      const subject = isRu
        ? `Litera — Статус заказа #${orderNum}: ${status}`
        : `Litera — Order #${orderNum} status: ${status}`;
      const text = isRu
        ? `Статус вашего заказа #${orderNum} обновлён: ${status}.`
        : `Your order #${orderNum} status has been updated to: ${status}.`;
      const html = wrapLiteraLayout({
        title: subject,
        preheader: subject,
        lang: isRu ? "ru" : "en",
        bodyHtml: `<h2 style="margin:0 0 12px;font-size:20px;">${escapeHtml(subject)}</h2><p style="margin:0;">${escapeHtml(text)}</p>`,
      });
      return { subject, html, text };
    }

    case "admin_notification": {
      const eventTitle = escapeHtml(data.eventTitle || "Litera Notification");
      const summary = escapeHtml(data.summary || "");
      const subject = `Litera Admin — ${data.eventTitle || "Notification"}`;
      const html = wrapLiteraLayout({
        title: subject,
        preheader: subject,
        lang: isRu ? "ru" : "en",
        bodyHtml: `<h2 style="margin:0 0 12px;font-size:20px;">${eventTitle}</h2><p style="margin:0;white-space:pre-line;">${summary}</p>`,
      });
      const text = `${data.eventTitle || "Litera Notification"}\n\n${data.summary || ""}`.trim();
      return { subject, html, text };
    }

    case "inquiry_reply": {
      const userName = escapeHtml(data.userName || (isRu ? "Читатель" : "Guest"));
      const adminName = escapeHtml(
        data.adminName || (isRu ? "Администратор Litera" : "Litera Support"),
      );
      const message = String(data.text || "").trim();
      if (!message) {
        throw new Error("Missing inquiry reply text");
      }
      const subject =
        String(data.subject || "").trim() ||
        (isRu ? "Ответ от службы поддержки Litera" : "Litera Support Reply");
      const html = wrapLiteraLayout({
        title: subject,
        preheader: subject,
        lang: isRu ? "ru" : "en",
        bodyHtml: `
          <h2 style="margin:0 0 12px;font-size:20px;">${isRu ? `Здравствуйте, ${userName}!` : `Hello, ${userName}!`}</h2>
          <p style="margin:0 0 14px;color:#475569;">${isRu ? `Администратор <strong>${adminName}</strong> ответил на ваше обращение:` : `Support agent <strong>${adminName}</strong> replied to your inquiry:`}</p>
          <div style="background:#f1f5f9;border-left:4px solid #4d62f0;border-radius:8px;padding:16px 18px;white-space:pre-line;color:#0f172a;">${escapeHtml(message)}</div>
        `,
      });
      const text = isRu
        ? `Здравствуйте, ${data.userName || "Читатель"}!\n\n${data.adminName || "Администратор Litera"}:\n\n${message}`
        : `Hello, ${data.userName || "Guest"}!\n\n${data.adminName || "Litera Support"}:\n\n${message}`;
      return { subject, html, text };
    }

    default:
      throw new Error("Unsupported or disallowed email template");
  }
}

function buildEmailJsTemplateParams({ to, template, data, rendered, replyTo, cfg }) {
  const safeName = String(
    data.userName || data.customerName || data.firstName || "Читатель",
  ).slice(0, 120);
  const safeAdminName = String(data.adminName || "Litera Bookstore").slice(0, 120);
  const emailText = String(rendered.text || rendered.html || "").slice(0, 20_000);
  const emailHtml = String(rendered.html || "").slice(0, 50_000);
  const cleanReplyTo = validateEmailAddress(replyTo || cfg.replyTo) || DEFAULT_EMAIL_REPLY_TO;

  return {
    ...data,
    to_email: to,
    email: to,
    user_email: to,
    recipient: to,
    to,
    to_name: safeName,
    user_name: safeName,
    name: "Litera Bookstore",
    from_name: "Litera Bookstore",
    admin_name: safeAdminName,
    sender_name: safeAdminName,
    subject: String(rendered.subject || "Litera Bookstore").slice(0, 200),
    title: String(rendered.subject || "Litera Bookstore").slice(0, 200),
    message: emailText,
    text: emailText,
    reply: emailText,
    content: emailText,
    html: emailHtml,
    email_html: emailHtml,
    code: String(data.code || ""),
    verification_code: String(data.code || ""),
    otp: String(data.code || ""),
    time: new Date().toLocaleString("ru-RU"),
    reply_to: cleanReplyTo,
    template_name: template || "custom",
  };
}

export async function sendEmailJsEmail({
  to,
  template,
  data = {},
  subject,
  html,
  text,
  replyTo,
  env = null,
} = {}) {
  const cleanTo = validateEmailAddress(to);
  if (!cleanTo) {
    return {
      success: false,
      provider: "emailjs",
      template: template || null,
      recipient: to || null,
      error: "Invalid recipient email address",
      statusCode: 400,
    };
  }

  if (template && !ALLOWED_TEMPLATES.includes(template)) {
    return {
      success: false,
      provider: "emailjs",
      template: template || null,
      recipient: cleanTo,
      error: "Unsupported or disallowed email template",
      statusCode: 400,
    };
  }

  const cfg = getEmailJsConfig(env);
  if (
    (!cfg.serviceId || !cfg.templateId || !cfg.publicKey) &&
    !cfg.resendApiKey
  ) {
    return {
      success: false,
      provider: "emailjs",
      template: template || null,
      recipient: cleanTo,
      error: "EMAILJS_CONFIGURATION_MISSING",
      statusCode: 503,
    };
  }

  let rendered = { subject, html, text };
  try {
    if (template) {
      rendered = renderEmailTemplate(template, data);
    } else if (!subject || (!html && !text)) {
      throw new Error("Custom email requires a subject and body");
    }
  } catch (err) {
    return {
      success: false,
      provider: "emailjs",
      template: template || null,
      recipient: cleanTo,
      error: err.message,
      statusCode: 400,
    };
  }

  if (cfg.serviceId && cfg.templateId && cfg.publicKey) {
    const templateParams = buildEmailJsTemplateParams({
      to: cleanTo,
      template,
      data,
      rendered,
      replyTo,
      cfg,
    });
    const payload = {
      lib_version: "5.0.3",
      service_id: cfg.serviceId,
      template_id: cfg.templateId,
      user_id: cfg.publicKey,
      template_params: templateParams,
    };
    if (cfg.privateKey) {
      payload.accessToken = cfg.privateKey;
    }

    try {
      const res = await fetch(EMAILJS_API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: SITE_BASE_URL,
          Referer: `${SITE_BASE_URL}/`,
        },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        return {
          success: true,
          provider: "emailjs",
          template: template || "custom",
          recipient: cleanTo,
          statusCode: 200,
        };
      }
      if (!cfg.resendApiKey) {
        return {
          success: false,
          provider: "emailjs",
          template: template || "custom",
          recipient: cleanTo,
          error: "EMAILJS_SEND_FAILED",
          statusCode: res.status === 429 ? 429 : 502,
        };
      }
    } catch {
      if (!cfg.resendApiKey) {
        return {
          success: false,
          provider: "emailjs",
          template: template || "custom",
          recipient: cleanTo,
          error: "EMAILJS_NETWORK_ERROR",
          statusCode: 502,
        };
      }
    }
  }

  if (cfg.resendApiKey) {
    try {
      const res = await fetch(RESEND_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.resendApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: cfg.resendFrom,
          to: [cleanTo],
          reply_to: validateEmailAddress(replyTo || cfg.replyTo) || DEFAULT_EMAIL_REPLY_TO,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        return {
          success: true,
          provider: "resend",
          id: json?.id || null,
          template: template || "custom",
          recipient: cleanTo,
          statusCode: 200,
        };
      }
      return {
        success: false,
        provider: "resend",
        template: template || "custom",
        recipient: cleanTo,
        error: json?.message || "RESEND_SEND_FAILED",
        statusCode: 502,
      };
    } catch {
      return {
        success: false,
        provider: "resend",
        template: template || "custom",
        recipient: cleanTo,
        error: "RESEND_NETWORK_ERROR",
        statusCode: 502,
      };
    }
  }

  return {
    success: false,
    provider: "emailjs",
    template: template || "custom",
    recipient: cleanTo,
    error: "EMAILJS_SEND_FAILED",
    statusCode: 502,
  };
}
