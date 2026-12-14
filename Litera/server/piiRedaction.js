/**
 * Server-side PII detection and redaction before transmitting any customer text
 * to external AI services (Gemini, etc.).
 */
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const CARD_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const PHONE_RE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{3,4}\b/g;
const ORDER_RE = /\bLB-\d{4,10}\b/gi;
const SECRET_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._-]+|litera_session=[^\s;]+|password\s*[:=]\s*\S+)/gi;
const ADDRESS_RE =
  /(?:^|[\s,(])(?:ул\.|улица|бул\.|проспект|пр-т|кв\.|street|str\.|avenue|ave\.|blvd\.|road|rd\.)\s+[^\n,;]{2,45}/gi;

export function redactPiiForExternalAi(input) {
  if (typeof input !== "string" || !input) return "";
  let out = input;
  out = out.replace(SECRET_RE, "[REDACTED_SECRET]");
  out = out.replace(EMAIL_RE, "[REDACTED_EMAIL]");
  out = out.replace(ORDER_RE, "[REDACTED_ORDER_ID]");
  out = out.replace(CARD_RE, (match) => {
    const digits = match.replace(/\D/g, "");
    return digits.length >= 13 && digits.length <= 19
      ? "[REDACTED_CARD]"
      : match;
  });
  out = out.replace(PHONE_RE, (match) => {
    const digits = match.replace(/\D/g, "");
    // Avoid redacting years/prices (e.g. 2026) — only redact >= 8-digit phone numbers
    return digits.length >= 8 ? "[REDACTED_PHONE]" : match;
  });
  out = out.replace(ADDRESS_RE, (match) => {
    const leadingSpace = /^[\s,(]/.test(match) ? match[0] : "";
    return `${leadingSpace}[REDACTED_ADDRESS]`;
  });
  return out;
}

export function isExternalAiDisabled(env = null) {
  const flag =
    env?.DISABLE_EXTERNAL_AI ??
    globalThis.process?.env?.DISABLE_EXTERNAL_AI ??
    "";
  return String(flag).toLowerCase() === "true" || flag === true;
}
