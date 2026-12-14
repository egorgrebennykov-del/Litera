import process from "node:process";
import "dotenv/config";

function resolveEndpoints() {
  const subdomain = (
    process.env.NHOST_SUBDOMAIN ||
    process.env.VITE_NHOST_SUBDOMAIN ||
    "obegxwkaubqkjhsjxnrs"
  ).trim();
  const region = (
    process.env.NHOST_REGION ||
    process.env.VITE_NHOST_REGION ||
    "eu-central-1"
  ).trim();
  const adminSecret = (
    process.env.NHOST_ADMIN_SECRET ||
    process.env.HASURA_GRAPHQL_ADMIN_SECRET ||
    ""
  ).trim();

  const rawGraphql = (
    process.env.NHOST_GRAPHQL_URL ||
    process.env.VITE_NHOST_GRAPHQL_URL ||
    ""
  ).trim();

  const metadataUrl = rawGraphql.includes("/v1/graphql")
    ? rawGraphql.replace(/\/v1\/graphql$/, "/v1/metadata")
    : `https://${subdomain}.hasura.${region}.nhost.run/v1/metadata`;

  const graphqlUrl =
    rawGraphql || `https://${subdomain}.hasura.${region}.nhost.run/v1/graphql`;

  return { metadataUrl, graphqlUrl, adminSecret };
}

async function postMetadata(metadataUrl, adminSecret, body) {
  const res = await fetch(metadataUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-hasura-admin-secret": adminSecret,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(
      `Hasura metadata error (${res.status}): ${JSON.stringify(json)}`,
    );
  }
  return json;
}

function collectPublicDrops(metadata) {
  const ops = [];
  for (const src of metadata?.sources || []) {
    const sourceName = src.name || "default";
    for (const tableEntry of src.tables || []) {
      for (const op of ["select", "insert", "update", "delete"]) {
        const perms = tableEntry[`${op}_permissions`] || [];
        if (perms.some((p) => p.role === "public")) {
          ops.push({
            type: `pg_drop_${op}_permission`,
            args: {
              source: sourceName,
              table: tableEntry.table,
              role: "public",
            },
          });
        }
      }
    }
    for (const fnEntry of src.functions || []) {
      const perms = fnEntry.permissions || [];
      if (perms.some((p) => p.role === "public")) {
        ops.push({
          type: "pg_drop_function_permission",
          args: {
            source: sourceName,
            function: fnEntry.function,
            role: "public",
          },
        });
      }
    }
  }
  return ops;
}

async function verifyAnonymousRejected(graphqlUrl) {
  for (const labelQuery of [
    { label: "app_users", query: "{ app_users(limit: 1) { id } }" },
    { label: "books", query: "{ books(limit: 1) { id } }" },
  ]) {
    const res = await fetch(graphqlUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: labelQuery.query }),
    });
    const json = await res.json().catch(() => null);
    const hasData =
      res.ok && json?.data && !json?.errors && json.data[labelQuery.label] !== undefined;
    if (hasData) {
      throw new Error(
        `Anonymous GraphQL still exposed ${labelQuery.label}: ${JSON.stringify(json)}`,
      );
    }
    console.log(
      `Anonymous GraphQL (${labelQuery.label}) rejected (status=${res.status}): ${json?.errors?.[0]?.message || "denied"}`,
    );
  }
}

async function main() {
  const { metadataUrl, graphqlUrl, adminSecret } = resolveEndpoints();
  if (!adminSecret) {
    throw new Error("Missing NHOST_ADMIN_SECRET in environment");
  }

  console.log(`Inspecting Hasura metadata at ${metadataUrl}...`);
  const initialMetadata = await postMetadata(metadataUrl, adminSecret, {
    type: "export_metadata",
    args: {},
  });

  const dropOps = collectPublicDrops(initialMetadata);
  if (dropOps.length === 0) {
    console.log("No public role permissions found to drop.");
  } else {
    console.log(`Dropping ${dropOps.length} public role permissions via bulk API...`);
    for (const op of dropOps) {
      const target = op.args.table
        ? `${op.args.table.schema}.${op.args.table.name}`
        : `${op.args.function.schema}.${op.args.function.name}`;
      console.log(`  - ${op.type}: ${target}`);
    }
    await postMetadata(metadataUrl, adminSecret, {
      type: "bulk",
      args: dropOps,
    });
  }

  const verifiedMetadata = await postMetadata(metadataUrl, adminSecret, {
    type: "export_metadata",
    args: {},
  });
  const remaining = collectPublicDrops(verifiedMetadata);
  if (remaining.length > 0) {
    throw new Error(
      `Remaining public permissions detected after bulk drop: ${JSON.stringify(remaining)}`,
    );
  }
  console.log("Verified: 0 public role permissions remain in Hasura metadata.");

  await verifyAnonymousRejected(graphqlUrl);
  console.log("Nhost public permissions lockdown complete.");
}

main().catch((err) => {
  console.error("Lockdown failed:", err);
  process.exit(1);
});
