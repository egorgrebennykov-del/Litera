/**
 * CSRF same-origin enforcement helper for state-changing HTTP requests.
 */
export function isSameOriginRequest(request) {
  const expected = new URL(request.url).origin;
  const origin = request.headers.get("origin");
  if (origin) {
    return origin === expected;
  }

  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }

  const referer = request.headers.get("referer");
  if (!referer) {
    return true;
  }

  try {
    return new URL(referer).origin === expected;
  } catch {
    return false;
  }
}

export const isSameOrigin = isSameOriginRequest;
