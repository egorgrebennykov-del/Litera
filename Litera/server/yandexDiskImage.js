const YANDEX_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const yandexDiskCache = new Map();

const THUMB_SUFFIX_RE =
  /[_-](?:50|65|80|100|120|150|180|200|240)\.[a-z0-9]+$/i;

export function clearYandexDiskImageCache() {
  yandexDiskCache.clear();
}

export function isYandexDiskUrl(url) {
  if (typeof url !== "string") return false;
  return url.includes("disk.yandex.") || url.includes("disk.360.yandex.");
}

export function extractPartHint(title = "") {
  const str = String(title || "").trim();
  if (!str) return "";
  const match =
    /(?:^|[\s.,;(«"])(?:часть|ч\.?|том|т\.?|книга|выпуск|part|vol\.?)\s*[:№#-]?\s*(\d{1,3})(?!\s*(?:книг|том|част))/i.exec(
      str,
    );
  return match ? match[1] : "";
}

function makePartNumberRegex(partHint) {
  if (!partHint) return null;
  const escaped = String(partHint).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^0-9])${escaped}(?:$|[^0-9])`);
}

export function pickBestImageItem(items, titleHint = "") {
  if (!Array.isArray(items) || items.length === 0) return null;

  const candidates = items.filter(
    (item) =>
      item?.type === "file" &&
      (item.media_type === "image" ||
        /\.(?:jpe?g|png|webp|gif)$/i.test(String(item.name || ""))) &&
      Boolean(item.preview || item.file),
  );
  if (candidates.length === 0) return null;

  const partHint = extractPartHint(titleHint);
  const partRx = makePartNumberRegex(partHint);

  let bestItem = candidates[0];
  let bestScore = -Infinity;

  for (const item of candidates) {
    const name = String(item.name || "");
    const isThumb = THUMB_SUFFIX_RE.test(name);
    const cleanName = name.replace(THUMB_SUFFIX_RE, "");

    let score = isThumb ? -1000 : 100;
    if (partRx && partRx.test(cleanName)) {
      score += 500;
    }

    const sizeNum = Number(item.size) || 0;
    const sizeCompare = sizeNum > 0 ? Math.min(200, sizeNum / 10000) : 0;
    const totalScore = score + sizeCompare;

    if (totalScore > bestScore) {
      bestScore = totalScore;
      bestItem = item;
    }
  }

  return bestItem?.preview || bestItem?.file || null;
}

export function pickMatchingSubdir(items, titleHint = "") {
  if (!Array.isArray(items) || items.length === 0) return null;

  const dirs = items.filter((item) => item?.type === "dir" && item?.name);
  if (dirs.length === 0) return null;

  const partHint = extractPartHint(titleHint);
  const partRx = makePartNumberRegex(partHint);
  if (partRx) {
    const matched = dirs.find((dir) => partRx.test(String(dir.name || "")));
    if (matched) return matched;
  }

  return dirs[0];
}

async function fetchYandexResource(publicUrl, subPath, fetchImpl) {
  const params = new URLSearchParams({
    public_key: publicUrl,
    preview_size: "L",
    limit: "50",
  });
  if (subPath) {
    params.set("path", subPath);
  }
  const apiUrl = `https://cloud-api.yandex.net/v1/disk/public/resources?${params.toString()}`;
  const res = await fetchImpl(apiUrl);
  if (!res?.ok) {
    return { transientError: (res?.status || 0) >= 500, data: null };
  }
  const data = await res.json().catch(() => null);
  return { transientError: false, data };
}

export async function resolveYandexDiskImageUrl(
  publicUrl,
  { titleHint = "", fetchImpl = fetch } = {},
) {
  const cleanUrl = String(publicUrl || "").trim();
  if (!cleanUrl || !isYandexDiskUrl(cleanUrl)) return null;

  const partHint = extractPartHint(titleHint);
  const cacheKey = `${cleanUrl}::${partHint}`;
  const cached = yandexDiskCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.url;
  }

  try {
    const rootRes = await fetchYandexResource(cleanUrl, "", fetchImpl);
    if (rootRes.transientError || !rootRes.data) return null;

    const rootData = rootRes.data;
    let resolvedUrl = rootData.preview || rootData.file || null;

    if (
      !resolvedUrl &&
      rootData.type === "dir" &&
      Array.isArray(rootData._embedded?.items)
    ) {
      resolvedUrl = pickBestImageItem(rootData._embedded.items, titleHint);

      if (!resolvedUrl) {
        const subdir = pickMatchingSubdir(rootData._embedded.items, titleHint);
        if (subdir) {
          const subPath = subdir.path || `/${subdir.name}`;
          const subRes = await fetchYandexResource(cleanUrl, subPath, fetchImpl);
          if (!subRes.transientError && Array.isArray(subRes.data?._embedded?.items)) {
            resolvedUrl = pickBestImageItem(
              subRes.data._embedded.items,
              titleHint,
            );
          }
        }
      }
    }

    if (yandexDiskCache.size >= 2000) {
      const oldestKey = yandexDiskCache.keys().next().value;
      if (oldestKey !== undefined) yandexDiskCache.delete(oldestKey);
    }
    yandexDiskCache.set(cacheKey, {
      url: resolvedUrl,
      expiresAt: Date.now() + YANDEX_CACHE_TTL_MS,
    });

    return resolvedUrl;
  } catch {
    return null;
  }
}
