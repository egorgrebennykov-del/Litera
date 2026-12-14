const INVALID_IMAGE_URL_PATTERNS = [
  ".html",
  ".htm",
  ".php",
  "route=product",
  "product_id=",
  "go.ast.ru/",
  "/site/books/",
  "popuri.by/catalog/",
  "papury.by/catalog/",
  "mann-ivanov-ferber.ru/books/",
  "mann-ivanov-ferber.ru/catalog/",
];

export function hasValidImageUrl(sourceUrl) {
  if (!sourceUrl || typeof sourceUrl !== "string") return false;
  const str = sourceUrl.trim();
  if (str.startsWith("data:image/")) {
    return true;
  }
  if (/\s/.test(str)) return false;
  if (str.startsWith("/")) {
    return str.length > 1;
  }
  if (!str.startsWith("http://") && !str.startsWith("https://")) return false;
  if (str.length < 10) return false;
  const lower = str.toLowerCase();
  return !INVALID_IMAGE_URL_PATTERNS.some((pattern) => lower.includes(pattern));
}

export default function enhancedImageUrl(sourceUrl, options = {}) {
  if (!sourceUrl || typeof sourceUrl !== "string") return "";

  // Data URIs (dynamic SVG covers)
  if (sourceUrl.startsWith("data:image/")) {
    return sourceUrl;
  }

  const resolved = sourceUrl.trim();
  if (/\s/.test(resolved)) return "";

  // Local assets or already enhanced
  if (resolved.startsWith("/assets/") || resolved.startsWith("/api/enhance-image")) {
    return resolved;
  }

  // Reject HTML web pages or PHP product links
  const lower = resolved.toLowerCase();
  if (INVALID_IMAGE_URL_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return "";
  }

  // AST book redirect links or codes (ASE or AST prefix)
  const astCodeMatch = resolved.match(/(AS[ET]\d{6,18})/i);
  if (astCodeMatch) {
    return `https://cdn.ast.ru/v2/${astCodeMatch[1].toUpperCase()}/COVER/cover1__w340.jpg`;
  }

  // Yandex Disk public view links -> proxy via backend for real preview bytes
  if (resolved.includes("disk.yandex.") || resolved.includes("disk.360.yandex.")) {
    const title = String(options?.title || "").trim().slice(0, 120);
    return `/api/enhance-image?url=${encodeURIComponent(resolved)}${
      title ? `&title=${encodeURIComponent(title)}` : ""
    }`;
  }

  return resolved;
}
