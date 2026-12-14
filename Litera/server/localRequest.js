export function localRequestUrl(req) {
  const host = req.headers.host;
  if (!host) throw new Error("Missing Host header");
  const url = new URL(req.url || "/", `http://${host}`);
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.host !== host
  ) {
    throw new Error("Only local hosts are allowed");
  }
  return url;
}

export async function localWebRequest(req, readBody) {
  const url = localRequestUrl(req);
  const method = (req.method || "GET").toUpperCase();
  const body = ["GET", "HEAD"].includes(method) ? undefined : await readBody(req);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (v !== undefined) {
      headers.set(k, String(v));
    }
  }
  return new Request(url, { method, headers, body });
}
