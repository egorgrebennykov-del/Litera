import { writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const targetFile = path.resolve(rootDir, "server", "workerEnv.js");

// Load non-secret defaults from `.env`; runtime secrets (NHOST_ADMIN_SECRET,
// GEMINI_API_KEY, RESEND_API_KEY, EMAILJS_PRIVATE_KEY, SESSION_SECRET, GITHUB_TOKEN)
// must be supplied via Worker bindings / secrets and NEVER bundled here.
dotenv.config({ path: path.resolve(rootDir, ".env") });

const KEYS = [
  "NHOST_SUBDOMAIN",
  "NHOST_REGION",
  "NHOST_GRAPHQL_URL",
  "SUPPORT_EMAIL",
  "VITE_EMAILJS_SERVICE_ID",
  "VITE_EMAILJS_TEMPLATE_ID",
  "VITE_EMAILJS_PUBLIC_KEY",
];

const envObj = {};
for (const key of KEYS) {
  const val = process.env[key];
  if (typeof val === "string" && val.trim() && !val.includes("{{")) {
    envObj[key] = val.trim();
  }
}

if (!envObj.NHOST_SUBDOMAIN && process.env.VITE_NHOST_SUBDOMAIN) {
  envObj.NHOST_SUBDOMAIN = String(process.env.VITE_NHOST_SUBDOMAIN).trim();
}
if (!envObj.NHOST_REGION && process.env.VITE_NHOST_REGION) {
  envObj.NHOST_REGION = String(process.env.VITE_NHOST_REGION).trim();
}
if (!envObj.NHOST_GRAPHQL_URL && envObj.NHOST_SUBDOMAIN && envObj.NHOST_REGION) {
  envObj.NHOST_GRAPHQL_URL = `https://${envObj.NHOST_SUBDOMAIN}.graphql.${envObj.NHOST_REGION}.nhost.run/v1`;
}

const content = `// Auto-generated non-secret public defaults during build.\nexport default ${JSON.stringify(envObj, null, 2)};\n`;
writeFileSync(targetFile, content, "utf8");
console.log(
  `[generate-worker-env] Wrote workerEnv.js with ${Object.keys(envObj).length} non-secret key(s).`,
);
