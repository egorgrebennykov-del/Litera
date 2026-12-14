import test from "node:test";
import assert from "node:assert/strict";
import {
  SESSION_COOKIE_NAME,
  authorizeRestRequest,
  clearRevocationCacheForTests,
  revokeSessionFromRequest,
  signSessionToken,
  verifySessionToken,
} from "../server/authGuard.js";

const ENV = {
  SESSION_SECRET: "auth-guard-unit-test-secret-0123456789abcdef",
};

test("HMAC session tokens sign, verify, reject tampering, and respect KV/memory revocation", async () => {
  clearRevocationCacheForTests();
  const token = await signSessionToken(
    {
      id: "user-123",
      firstName: "Анна",
      lastName: "Каренина",
      email: "anna@example.com",
      status: "user",
      role: '["user"]',
    },
    ENV,
  );

  const verified = await verifySessionToken(token, ENV);
  assert.ok(verified);
  assert.equal(verified.uid, "user-123");
  assert.deepEqual(verified.roles, ["user"]);

  // Tampered payload rejected
  const parts = token.split(".");
  assert.equal(parts.length, 2);
  const tampered = `${parts[0].slice(0, -2)}AA.${parts[1]}`;
  assert.equal(await verifySessionToken(tampered, ENV), null);

  // Revocation via KV store blocks subsequent verifySessionToken even with fresh cache
  const kvStore = new Map();
  const envWithKv = {
    ...ENV,
    SESSION_REVOCATION_KV: {
      async get(key) {
        return kvStore.get(key) ?? null;
      },
      async put(key, val) {
        kvStore.set(key, val);
      },
    },
  };

  const req = new Request("https://litera.local/api/auth/logout", {
    method: "POST",
    headers: {
      Origin: "https://litera.local",
      Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    },
  });
  await revokeSessionFromRequest(req, envWithKv);
  assert.equal(await verifySessionToken(token, envWithKv), null);

  clearRevocationCacheForTests();
  // Still revoked in KV even after clearing local memory map
  assert.equal(await verifySessionToken(token, envWithKv), null);
});

test("authorizeRestRequest enforces CSRF, authentication, owner scoping, field allowlists, and order/user blocks", async () => {
  clearRevocationCacheForTests();
  const userToken = await signSessionToken(
    {
      id: "u-own",
      email: "reader@example.com",
      status: "user",
      role: '["user"]',
    },
    ENV,
  );
  const adminToken = await signSessionToken(
    {
      id: "u-admin",
      email: "admin@example.com",
      status: "privileged",
      role: '["admin"]',
    },
    ENV,
  );

  const userCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(userToken)}`;
  const adminCookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(adminToken)}`;

  // 1. Cross-origin state-changing request -> 403
  const csrfRes = await authorizeRestRequest(
    new Request("https://litera.local/api/rest/v1/cart", {
      method: "POST",
      headers: {
        Origin: "https://attacker.example",
        Cookie: userCookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Book" }),
    }),
    ENV,
  );
  assert.equal(csrfRes.response?.status, 403);

  // 2. Unauthenticated private table access -> 401
  const unauthUser = await authorizeRestRequest(
    new Request("https://litera.local/api/rest/v1/user", { method: "GET" }),
    ENV,
  );
  assert.equal(unauthUser.response?.status, 401);

  const unauthCart = await authorizeRestRequest(
    new Request("https://litera.local/api/rest/v1/cart", { method: "GET" }),
    ENV,
  );
  assert.equal(unauthCart.response?.status, 401);

  // 3. Regular user cannot read or mutate foreign user or foreign cart -> 403
  const foreignUser = await authorizeRestRequest(
    new Request("https://litera.local/api/rest/v1/user?id=eq.u-other", {
      method: "GET",
      headers: { Cookie: userCookie },
    }),
    ENV,
  );
  assert.equal(foreignUser.response?.status, 403);

  const foreignCart = await authorizeRestRequest(
    new Request("https://litera.local/api/rest/v1/cart?user_id=eq.u-other", {
      method: "GET",
      headers: { Cookie: userCookie },
    }),
    ENV,
  );
  assert.equal(foreignCart.response?.status, 403);

  // Regular user accessing own cart auto-scopes owner param cleanly
  const ownCart = await authorizeRestRequest(
    new Request("https://litera.local/api/rest/v1/cart", {
      method: "GET",
      headers: { Cookie: userCookie },
    }),
    ENV,
  );
  assert.equal(ownCart.response, undefined);
  assert.equal(new URL(ownCart.request.url).searchParams.get("user_id"), "eq.u-own");

  // 4. Regular user cannot escalate role/status or set password_hash on self PATCH -> 403
  for (const field of ["role", "status", "password_hash"]) {
    const patchEscalation = await authorizeRestRequest(
      new Request("https://litera.local/api/rest/v1/user?id=eq.u-own", {
        method: "PATCH",
        headers: {
          Origin: "https://litera.local",
          Cookie: userCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ [field]: "privileged" }),
      }),
      ENV,
    );
    assert.equal(patchEscalation.response?.status, 403, `expected 403 for ${field}`);
  }

  // Regular user CAN patch firstName / adresses
  const selfPatch = await authorizeRestRequest(
    new Request("https://litera.local/api/rest/v1/user?id=eq.u-own", {
      method: "PATCH",
      headers: {
        Origin: "https://litera.local",
        Cookie: userCookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ firstName: "Анна", ignoredField: 123 }),
    }),
    ENV,
  );
  assert.equal(selfPatch.response, undefined);
  const patchedBody = await selfPatch.request.json();
  assert.deepEqual(patchedBody, { firstName: "Анна" });

  // 5. Order mutations & user POST/DELETE blocked on REST
  for (const m of ["POST", "PATCH", "DELETE"]) {
    const ordMut = await authorizeRestRequest(
      new Request("https://litera.local/api/rest/v1/orders_in_progress", {
        method: m,
        headers: {
          Origin: "https://litera.local",
          Cookie: adminCookie,
          "Content-Type": "application/json",
        },
        body: m === "DELETE" ? undefined : "{}",
      }),
      ENV,
    );
    assert.equal(ordMut.response?.status, 403, `expected 403 for orders ${m}`);
  }

  for (const m of ["POST", "DELETE"]) {
    const usrMut = await authorizeRestRequest(
      new Request("https://litera.local/api/rest/v1/user", {
        method: m,
        headers: {
          Origin: "https://litera.local",
          Cookie: adminCookie,
          "Content-Type": "application/json",
        },
        body: m === "DELETE" ? undefined : "{}",
      }),
      ENV,
    );
    assert.equal(usrMut.response?.status, 403, `expected 403 for user ${m}`);
  }

  // Admin can read foreign orders & inquiries
  const adminOrders = await authorizeRestRequest(
    new Request("https://litera.local/api/rest/v1/orders_in_progress", {
      method: "GET",
      headers: { Cookie: adminCookie },
    }),
    ENV,
  );
  assert.equal(adminOrders.response, undefined);

  const userInq = await authorizeRestRequest(
    new Request("https://litera.local/api/rest/v1/inquiries", {
      method: "GET",
      headers: { Cookie: userCookie },
    }),
    ENV,
  );
  assert.equal(userInq.response?.status, 403);
});
