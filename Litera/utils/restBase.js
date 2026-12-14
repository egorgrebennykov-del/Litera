// Central REST origin for the frontend data layer.
// Requests go same-origin to /api/rest/v1/* (handled by Cloudflare Worker or local Node server).

const configuredOrigin =
  typeof import.meta !== "undefined" && import.meta.env?.VITE_NHOST_REST_ORIGIN
    ? String(import.meta.env.VITE_NHOST_REST_ORIGIN).trim()
    : "";

export function restOrigin() {
  if (typeof window !== "undefined") {
    return configuredOrigin;
  }
  const port =
    (typeof globalThis !== "undefined" &&
      globalThis.process?.env?.BOOK_COMPARE_PORT) ||
    3001;
  return `http://127.0.0.1:${port}`;
}

export function restUrl(table) {
  return `${restOrigin()}/api/rest/v1/${table}`;
}
