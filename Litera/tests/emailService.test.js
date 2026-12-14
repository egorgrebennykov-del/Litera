import test from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_TEMPLATES,
  checkRateLimit,
  resetRateLimitsForTests,
  validateEmailAddress,
  renderEmailTemplate,
} from "../server/emailJsService.js";
import {
  handleEmailSendRoute,
  handleEmailTestRoute,
  resetEmailDailyLimitsForTests,
} from "../server/emailRoutes.js";
import { SESSION_COOKIE_NAME, signSessionToken } from "../server/authGuard.js";

const TEST_ENV = {
  SESSION_SECRET: "test-secret-for-email-unit-tests-123456",
  RESEND_API_KEY: "re_test_key",
  SUPPORT_EMAIL: "support@example.com",
};

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

test("ALLOWED_TEMPLATES and validateEmailAddress enforce safe inputs", () => {
  assert.ok(ALLOWED_TEMPLATES.includes("registration_verification"));
  assert.ok(ALLOWED_TEMPLATES.includes("password_recovery"));
  assert.ok(ALLOWED_TEMPLATES.includes("order_confirmation"));
  assert.ok(ALLOWED_TEMPLATES.includes("order_status_update"));
  assert.ok(ALLOWED_TEMPLATES.includes("admin_notification"));
  assert.ok(ALLOWED_TEMPLATES.includes("inquiry_reply"));

  assert.equal(validateEmailAddress("  User@Example.COM "), "user@example.com");
  assert.equal(validateEmailAddress("bad\r\n@example.com"), null);
  assert.equal(validateEmailAddress("not-an-email"), null);
});

test("renderEmailTemplate escapes HTML and renders all templates", () => {
  const reg = renderEmailTemplate("registration_verification", {
    firstName: '<script>alert(1)</script>',
    code: "123456",
    language: "ru",
  });
  assert.match(reg.subject, /123456/);
  assert.ok(!reg.html.includes("<script>"));
  assert.match(reg.html, /&lt;script&gt;/);

  const ord = renderEmailTemplate("order_confirmation", {
    orderNumber: "LB-100200",
    total: "€25.00",
    language: "en",
  });
  assert.match(ord.subject, /LB-100200/);
  assert.match(ord.html, /€25\.00/);
});

test("checkRateLimit enforces sliding window", () => {
  resetRateLimitsForTests();
  const k = "test-bucket";
  assert.equal(checkRateLimit(k, { maxRequests: 2, windowMs: 60_000 }).allowed, true);
  assert.equal(checkRateLimit(k, { maxRequests: 2, windowMs: 60_000 }).allowed, true);
  const blocked = checkRateLimit(k, { maxRequests: 2, windowMs: 60_000 });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);
});

test("email routes enforce CSRF, auth for privileged templates, and 3/day registration limit", async (t) => {
  resetRateLimitsForTests();
  resetEmailDailyLimitsForTests();
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    if (String(url).includes("api.resend.com")) {
      return new Response(JSON.stringify({ id: "msg_mock_1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 });
  };

  // Cross-origin POST rejected 403
  const csrfRes = await handleEmailSendRoute(
    new Request("https://litera.local/api/email/send", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        template: "registration_verification",
        to: "reader@example.com",
        data: { code: "123456" },
      }),
    }),
    TEST_ENV,
    jsonResponse,
  );
  assert.equal(csrfRes.status, 403);

  // Privileged template unauthenticated rejected 401
  const privUnauth = await handleEmailSendRoute(
    new Request("https://litera.local/api/email/send", {
      method: "POST",
      headers: {
        Origin: "https://litera.local",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        template: "inquiry_reply",
        to: "reader@example.com",
        data: { text: "Hello" },
      }),
    }),
    TEST_ENV,
    jsonResponse,
  );
  assert.equal(privUnauth.status, 401);

  // Daily registration code limit: 3 allowed, 4th returns 429
  for (let i = 1; i <= 3; i++) {
    const okRes = await handleEmailSendRoute(
      new Request("https://litera.local/api/email/send", {
        method: "POST",
        headers: {
          Origin: "https://litera.local",
          "Content-Type": "application/json",
          "cf-connecting-ip": `10.0.0.${i}`,
        },
        body: JSON.stringify({
          template: "registration_verification",
          to: "daily.reader@example.com",
          data: { code: `10000${i}` },
        }),
      }),
      TEST_ENV,
      jsonResponse,
    );
    assert.equal(okRes.status, 200);
  }

  const limitRes = await handleEmailSendRoute(
    new Request("https://litera.local/api/email/send", {
      method: "POST",
      headers: {
        Origin: "https://litera.local",
        "Content-Type": "application/json",
        "cf-connecting-ip": "10.0.0.99",
      },
      body: JSON.stringify({
        template: "registration_verification",
        to: "daily.reader@example.com",
        data: { code: "100009" },
      }),
    }),
    TEST_ENV,
    jsonResponse,
  );
  assert.equal(limitRes.status, 429);
  const limitJson = await limitRes.json();
  assert.equal(limitJson.error, "EMAIL_CODE_DAILY_LIMIT");

  // Email test route requires admin
  const testUnauth = await handleEmailTestRoute(
    new Request("https://litera.local/api/email/test", {
      method: "POST",
      headers: { Origin: "https://litera.local", "Content-Type": "application/json" },
      body: "{}",
    }),
    TEST_ENV,
    jsonResponse,
  );
  assert.equal(testUnauth.status, 401);

  const adminToken = await signSessionToken(
    {
      id: "admin-1",
      email: "admin@example.com",
      status: "privileged",
      role: '["admin"]',
    },
    TEST_ENV,
  );
  const testAdmin = await handleEmailTestRoute(
    new Request("https://litera.local/api/email/test", {
      method: "POST",
      headers: {
        Origin: "https://litera.local",
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(adminToken)}`,
      },
      body: JSON.stringify({ to: "admin@example.com" }),
    }),
    TEST_ENV,
    jsonResponse,
  );
  assert.equal(testAdmin.status, 200);
});
