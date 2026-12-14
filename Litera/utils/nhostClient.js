export const DEFAULT_NHOST_SUBDOMAIN = "obegxwkaubqkjhsjxnrs";
export const DEFAULT_NHOST_REGION = "eu-central-1";

function readRuntimeEnv() {
  const procEnv =
    typeof globalThis !== "undefined" && globalThis.process?.env
      ? globalThis.process.env
      : {};
  const viteSubdomain =
    typeof import.meta !== "undefined" ? import.meta.env?.VITE_NHOST_SUBDOMAIN : undefined;
  const viteRegion =
    typeof import.meta !== "undefined" ? import.meta.env?.VITE_NHOST_REGION : undefined;
  const viteGraphql =
    typeof import.meta !== "undefined" ? import.meta.env?.VITE_NHOST_GRAPHQL_URL : undefined;
  return {
    ...(viteSubdomain ? { VITE_NHOST_SUBDOMAIN: viteSubdomain } : {}),
    ...(viteRegion ? { VITE_NHOST_REGION: viteRegion } : {}),
    ...(viteGraphql ? { VITE_NHOST_GRAPHQL_URL: viteGraphql } : {}),
    ...procEnv,
  };
}

function cleanSecret(val) {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (!trimmed || trimmed.includes("{{")) return "";
  return trimmed;
}

export function getNhostConfig() {
  const env = readRuntimeEnv();
  const subdomain = (
    env.NHOST_SUBDOMAIN ||
    env.VITE_NHOST_SUBDOMAIN ||
    DEFAULT_NHOST_SUBDOMAIN
  ).trim();
  const region = (
    env.NHOST_REGION ||
    env.VITE_NHOST_REGION ||
    DEFAULT_NHOST_REGION
  ).trim();
  const graphqlUrl = (
    env.NHOST_GRAPHQL_URL ||
    env.VITE_NHOST_GRAPHQL_URL ||
    `https://${subdomain}.graphql.${region}.nhost.run/v1`
  ).trim();

  // Never resolve or send the Hasura admin secret in a browser environment.
  const isBrowser = typeof window !== "undefined";
  const adminSecret = isBrowser
    ? ""
    : cleanSecret(env.NHOST_ADMIN_SECRET || env.HASURA_GRAPHQL_ADMIN_SECRET);

  return {
    subdomain,
    region,
    graphqlUrl,
    adminSecret,
  };
}

export async function nhostGraphQL(query, variables = {}, options = {}) {
  const { graphqlUrl, adminSecret } = getNhostConfig();
  const headers = {
    "Content-Type": "application/json",
    ...(options.headers || {}),
  };

  if (adminSecret && !options.asPublic && typeof window === "undefined") {
    headers["x-hasura-admin-secret"] = adminSecret;
  }

  const response = await fetch(graphqlUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
  });

  const payload = await response.json().catch(() => null);

  if (!response.ok || (Array.isArray(payload?.errors) && payload.errors.length > 0)) {
    const firstErr = payload?.errors?.[0];
    const ext = firstErr?.extensions || {};
    const internalErr = ext?.internal?.error || {};
    const detailParts = [
      firstErr?.message,
      internalErr?.message,
      internalErr?.detail,
      ext?.code,
      internalErr?.code,
    ].filter(Boolean);
    const err = new Error(
      detailParts.join(" — ") ||
        payload?.message ||
        `Nhost GraphQL request failed (${response.status})`,
    );
    err.status = response.status;
    err.code = ext?.code || null;
    err.pgCode = internalErr?.code || null;
    err.extensions = ext;
    err.rawErrors = payload?.errors || null;
    throw err;
  }

  return payload?.data ?? {};
}

export function serializeUserRole(role) {
  if (typeof role === "string") {
    return role;
  }
  if (role == null) {
    return JSON.stringify(["user"]);
  }
  return JSON.stringify(role);
}

export const normalizeSearchText = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .trim();

export const tokenizeSearchQuery = (s) =>
  normalizeSearchText(s).match(/[\p{L}\p{N}]+/gu) ?? [];

export const SEARCH_STOPWORDS = new Set([
  "и", "в", "во", "на", "с", "со", "по", "для", "о", "об", "от", "из", "к",
  "ко", "у", "за", "про", "до", "при", "над", "под", "без", "не", "ни", "но",
  "а", "или", "the", "of", "and", "in", "to", "a", "an", "for", "on", "with",
]);

export function filterMeaningfulTokens(tokens) {
  const arr = Array.isArray(tokens) ? tokens : [];
  const filtered = arr.filter(
    (t) => t.length >= 2 && !SEARCH_STOPWORDS.has(t),
  );
  return filtered.length > 0 ? filtered : arr;
}

export function getRussianWordStem(word) {
  const w = normalizeSearchText(word);
  if (!w || w.length < 4) return w;

  // 3-char unambiguous inflection endings (strip only if stem length >= 4)
  const threeChar = w.replace(
    /(?:ами|ями|ого|его|ому|ему|ыми|ими|иям|иях|ией|ием)$/u,
    "",
  );
  if (threeChar !== w && threeChar.length >= 4) {
    return threeChar;
  }

  // Unambiguous 2-char adjective/noun endings (strip only if stem length >= 4)
  const twoCharSafe = w.replace(
    /(?:ый|ий|ой|ая|яя|ое|ее|ые|ие|ых|их|ым|им|ую|юю|ия|ию|ии|ье|ья|ью)$/u,
    "",
  );
  if (twoCharSafe !== w && twoCharSafe.length >= 4) {
    return twoCharSafe;
  }

  // Ambiguous 2-char consonant endings (ов/ам/ом... — require >= 5 chars remaining
  // so root nouns/surnames like "ислам", "носов", "чехов", "атом" stay intact)
  const twoCharStrict = w.replace(/(?:ов|ев|ей|ам|ям|ах|ях|ом|ем)$/u, "");
  if (twoCharStrict !== w && twoCharStrict.length >= 5) {
    return twoCharStrict;
  }

  // 1-char vowel endings (strip only if stem length >= 3)
  const oneChar = w.replace(/(?:а|я|ы|и|е|у|ю|о)$/u, "");
  if (oneChar !== w && oneChar.length >= 3) {
    return oneChar;
  }

  return w;
}

const ROOT_ALTERNATION_GROUPS = [
  ["турц", "турецк"],
  ["франц", "француз"],
  ["грец", "греческ"],
  ["герман", "немецк"],
  ["швец", "шведск"],
  ["польш", "польск"],
  ["чехи", "чешск"],
  ["казахстан", "казахск"],
  ["сказк", "сказок"],
  ["загадк", "загадок"],
  ["поговорк", "поговорок"],
  ["ребенок", "ребенк"],
  ["котенок", "котенк", "котят"],
  ["любовь", "любв"],
  ["камень", "камн"],
  ["ветер", "ветр"],
  ["дворец", "дворц"],
];

export function expandSearchTokenVariants(token) {
  const t = normalizeSearchText(token);
  if (!t) return [];

  const variants = [t];
  const seen = new Set(variants);
  const stem = getRussianWordStem(t);
  if (stem && stem !== t && stem.length >= 3 && !seen.has(stem)) {
    variants.push(stem);
    seen.add(stem);
  }

  if (t.length >= 4) {
    for (const group of ROOT_ALTERNATION_GROUPS) {
      if (group.some((root) => t.startsWith(root) || stem.startsWith(root))) {
        for (const root of group) {
          if (!seen.has(root)) {
            variants.push(root);
            seen.add(root);
          }
        }
      }
    }
  }

  return variants;
}

export function buildSearchBookPatterns(query) {
  const rawTokens = tokenizeSearchQuery(query);
  if (!rawTokens.length) {
    return { mainPatterns: [], extraPatterns: [] };
  }

  const tokens = filterMeaningfulTokens(rawTokens);
  const seen = new Set();
  const mainPatterns = [];

  for (const t of tokens) {
    if (seen.has(t)) continue;
    seen.add(t);
    mainPatterns.push(expandSearchTokenVariants(t).join("|"));
  }

  const extraPatterns = [];
  const cleanPhrase = rawTokens.join(" ");
  if (cleanPhrase.length >= 2) {
    extraPatterns.push(cleanPhrase);
  }

  const compact = normalizeSearchText(query).replace(/[^a-z0-9]/g, "");
  if (compact.length >= 4 && /\d{4,}/.test(compact) && compact !== cleanPhrase) {
    extraPatterns.push(compact);
  }

  return { mainPatterns, extraPatterns };
}
