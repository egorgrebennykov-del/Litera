import { isSameOriginRequest } from "./sameOrigin.js";
import { hasuraGraphQL } from "./hasuraProxy.js";
import {
  buildClearSessionCookies,
  buildSessionCookieHeader,
  getVerifiedSession,
  normalizeUserRoles,
  requirePrivilegedUser,
  revokeSessionFromRequest,
  signSessionToken,
} from "./authGuard.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function toSafeUser(row) {
  const roles = normalizeUserRoles({ status: row.status, role: row.role });
  return {
    id: row.id,
    firstName: row.firstName || "",
    lastName: row.lastName || "",
    email: row.email || "",
    status: row.status || "user",
    roles,
    role: roles[0] || "user",
  };
}

function attachSessionCookie(response, cookieHeader) {
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", cookieHeader);
  headers.set("Cache-Control", "private, no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function handleAuthRoute(request, env, urlObj, jsonResponse) {
  const { pathname } = urlObj;
  const method = request.method.toUpperCase();
  const isHttps = urlObj.protocol === "https:";

  if (method === "POST" && pathname === "/api/auth/check-email") {
    if (!isSameOriginRequest(request)) {
      return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const email = String(body?.email || "").trim().toLowerCase();
      if (!email || !EMAIL_RE.test(email)) {
        return jsonResponse({ error: "Enter a valid email" }, 400);
      }
      const data = await hasuraGraphQL(
        env,
        `query CheckEmail($email: String!) {
          app_users(where: { email: { _ilike: $email } }, limit: 1) { id }
        }`,
        { email },
      );
      const exists = Boolean(data?.app_users?.[0]?.id);
      return jsonResponse({ available: !exists }, 200);
    } catch (err) {
      const status = err?.status === 503 ? 503 : 502;
      return jsonResponse({ error: "Server error, try again later" }, status);
    }
  }

  if (method === "POST" && pathname === "/api/auth/register") {
    if (!isSameOriginRequest(request)) {
      return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const firstName = String(body?.firstName || "").trim().slice(0, 100);
      const lastName = String(body?.lastName || "").trim().slice(0, 100);
      const email = String(body?.email || "").trim().toLowerCase();
      const password = String(body?.password || "");
      const rawPhone = String(body?.phone || "").trim().slice(0, 40);

      if (!firstName) {
        return jsonResponse({ error: "First name is required" }, 400);
      }
      if (!email || !EMAIL_RE.test(email)) {
        return jsonResponse({ error: "Enter a valid email" }, 400);
      }
      if (!password || password.length < 8 || password.length > 72) {
        return jsonResponse(
          { error: "Password must be at least 8 characters" },
          400,
        );
      }

      const existing = await hasuraGraphQL(
        env,
        `query CheckEmailReg($email: String!) {
          app_users(where: { email: { _ilike: $email } }, limit: 1) { id }
        }`,
        { email },
      );
      if (existing?.app_users?.[0]?.id) {
        return jsonResponse({ error: "This email is already registered" }, 409);
      }

      const bcryptMod = await import("bcryptjs");
      const bcrypt = bcryptMod.default || bcryptMod;
      const passwordHash = await bcrypt.hash(password, 10);

      const ins = await hasuraGraphQL(
        env,
        `mutation RegisterUser($obj: app_users_insert_input!) {
          insert_app_users_one(object: $obj) {
            id firstName lastName email phone status role
          }
        }`,
        {
          obj: {
            firstName,
            lastName: lastName || "",
            email,
            password_hash: passwordHash,
            phone: rawPhone ? [rawPhone] : [],
            status: "user",
            role: JSON.stringify(["user"]),
          },
        },
      );

      const row = ins?.insert_app_users_one;
      if (!row?.id) {
        return jsonResponse({ error: "Could not create the account" }, 502);
      }

      const safeUser = toSafeUser(row);
      const token = await signSessionToken(safeUser, env);
      const res = jsonResponse({ user: safeUser }, 201);
      return attachSessionCookie(res, buildSessionCookieHeader(token, isHttps));
    } catch (err) {
      if (err?.status === 409) {
        return jsonResponse({ error: "This email is already registered" }, 409);
      }
      if (err?.status === 503) {
        return jsonResponse(
          { error: "Authentication service unavailable" },
          503,
        );
      }
      return jsonResponse({ error: "Could not create the account" }, 500);
    }
  }

  if (method === "POST" && pathname === "/api/auth/login") {
    if (!isSameOriginRequest(request)) {
      return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const identifier = String(body?.identifier || body?.email || "").trim();
      const password = String(body?.password || "");
      if (!identifier || !password) {
        return jsonResponse({ error: "Invalid email or password" }, 400);
      }

      const data = await hasuraGraphQL(
        env,
        `query LoginLookup($id: String!) {
          app_users(where: { _or: [{ email: { _ilike: $id } }, { firstName: { _ilike: $id } }] }, limit: 1) {
            id firstName lastName email password_hash status role
          }
        }`,
        { id: identifier },
      );

      const row = data?.app_users?.[0] || null;
      if (!row?.password_hash) {
        return jsonResponse({ error: "Invalid email or password" }, 401);
      }

      const bcryptMod = await import("bcryptjs");
      const bcrypt = bcryptMod.default || bcryptMod;
      const valid = await bcrypt.compare(password, row.password_hash);
      if (!valid) {
        return jsonResponse({ error: "Invalid email or password" }, 401);
      }

      const safeUser = toSafeUser(row);
      const token = await signSessionToken(safeUser, env);
      const res = jsonResponse({ user: safeUser }, 200);
      return attachSessionCookie(res, buildSessionCookieHeader(token, isHttps));
    } catch (err) {
      if (err?.status === 503) {
        return jsonResponse(
          { error: "Authentication service unavailable" },
          503,
        );
      }
      return jsonResponse({ error: "Authentication failed" }, 500);
    }
  }

  if (method === "POST" && pathname === "/api/auth/reset-password") {
    if (!isSameOriginRequest(request)) {
      return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
    }
    try {
      const body = await request.json().catch(() => ({}));
      const email = String(body?.email || "").trim().toLowerCase();
      const newPassword = String(body?.newPassword || "");
      if (!email || !EMAIL_RE.test(email)) {
        return jsonResponse({ error: "Enter a valid email" }, 400);
      }
      if (!newPassword || newPassword.length < 8 || newPassword.length > 72) {
        return jsonResponse(
          { error: "Password must be at least 8 characters" },
          400,
        );
      }

      const lookup = await hasuraGraphQL(
        env,
        `query LookupResetUser($email: String!) {
          app_users(where: { email: { _ilike: $email } }, limit: 1) {
            id firstName lastName email status role
          }
        }`,
        { email },
      );
      const row = lookup?.app_users?.[0] || null;
      if (!row?.id) {
        return jsonResponse({ error: "No account found with this email" }, 404);
      }

      const bcryptMod = await import("bcryptjs");
      const bcrypt = bcryptMod.default || bcryptMod;
      const passwordHash = await bcrypt.hash(newPassword, 10);

      await hasuraGraphQL(
        env,
        `mutation ResetPassword($id: uuid!, $hash: String!) {
          update_app_users_by_pk(pk_columns: { id: $id }, _set: { password_hash: $hash }) {
            id
          }
        }`,
        { id: row.id, hash: passwordHash },
      );

      const safeUser = toSafeUser(row);
      const token = await signSessionToken(safeUser, env);
      const res = jsonResponse({ user: safeUser }, 200);
      return attachSessionCookie(res, buildSessionCookieHeader(token, isHttps));
    } catch (err) {
      if (err?.status === 503) {
        return jsonResponse(
          { error: "Authentication service unavailable" },
          503,
        );
      }
      return jsonResponse({ error: "Could not update password" }, 500);
    }
  }

  if (method === "GET" && pathname === "/api/auth/me") {
    const session = await getVerifiedSession(request, env);
    if (!session) {
      const res = jsonResponse({ authenticated: false, user: null }, 401);
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "private, no-store");
      return new Response(res.body, { status: 401, headers });
    }
    const roles = normalizeUserRoles({
      status: session.status,
      roles: session.roles,
    });
    const res = jsonResponse(
      {
        authenticated: true,
        user: {
          id: session.uid,
          firstName: session.firstName || "",
          lastName: session.lastName || "",
          email: session.email || "",
          status: session.status || "user",
          roles,
          role: roles[0] || "user",
        },
      },
      200,
    );
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", "private, no-store");
    return new Response(res.body, { status: 200, headers });
  }

  if (method === "POST" && pathname === "/api/auth/logout") {
    if (!isSameOriginRequest(request)) {
      return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
    }
    await revokeSessionFromRequest(request, env);
    const res = jsonResponse({ ok: true }, 200);
    const headers = new Headers(res.headers);
    headers.set("Cache-Control", "private, no-store");
    for (const cookieStr of buildClearSessionCookies(isHttps)) {
      headers.append("Set-Cookie", cookieStr);
    }
    return new Response(res.body, { status: 200, headers });
  }

  if (method === "POST" && pathname === "/api/admin/users") {
    if (!isSameOriginRequest(request)) {
      return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
    }
    const auth = await requirePrivilegedUser(request, env);
    if (auth.response) return auth.response;

    try {
      const body = await request.json().catch(() => ({}));
      const cleanEmail = String(body?.email || "").trim().toLowerCase();
      const firstName =
        String(body?.firstName || "").trim().slice(0, 100) || cleanEmail;
      const lastName = String(body?.lastName || "").trim().slice(0, 100);
      const password = String(body?.password || "");
      const phone = body?.phone;
      const status = body?.status === "privileged" ? "privileged" : "user";

      if (!cleanEmail) {
        return jsonResponse({ error: "Email/login is required" }, 400);
      }
      if (!password || password.length < 4 || password.length > 72) {
        return jsonResponse(
          { error: "Password must be at least 4 characters" },
          400,
        );
      }

      const existing = await hasuraGraphQL(
        env,
        `query AdminCheckEmail($email: String!) {
          app_users(where: { email: { _ilike: $email } }, limit: 1) { id }
        }`,
        { email: cleanEmail },
      );
      if (existing?.app_users?.[0]?.id) {
        return jsonResponse(
          { error: "User with this email/login already exists" },
          409,
        );
      }

      const bcryptMod = await import("bcryptjs");
      const bcrypt = bcryptMod.default || bcryptMod;
      const hashedPassword = await bcrypt.hash(password, 10);

      let finalRoles;
      if (status === "privileged") {
        const rawRoles = Array.isArray(body?.roles) ? body.roles : [body?.roles];
        const filtered = rawRoles.filter(
          (r) => r === "vip" || r === "admin" || r === "developer",
        );
        finalRoles = filtered.length > 0 ? filtered : ["vip"];
      } else {
        finalRoles = ["user"];
      }

      const phoneArray = Array.isArray(phone)
        ? phone.map((p) => String(p || "").trim()).filter(Boolean)
        : typeof phone === "string" && phone.trim()
          ? [phone.trim()]
          : [];

      const created = await hasuraGraphQL(
        env,
        `mutation CreateUserByAdmin($obj: app_users_insert_input!) {
          insert_app_users_one(object: $obj) {
            id created_at firstName lastName email phone status role
          }
        }`,
        {
          obj: {
            firstName,
            lastName,
            email: cleanEmail,
            password_hash: hashedPassword,
            phone: phoneArray,
            status,
            role: JSON.stringify(finalRoles),
          },
        },
      );

      const row = created?.insert_app_users_one;
      if (!row?.id) {
        return jsonResponse({ error: "Could not create user in database" }, 502);
      }

      return jsonResponse(
        {
          user: {
            ...row,
            ...toSafeUser(row),
            role: row.role,
          },
        },
        201,
      );
    } catch (err) {
      if (err?.status === 409) {
        return jsonResponse(
          { error: "User with this email/login already exists" },
          409,
        );
      }
      return jsonResponse(
        { error: "Could not create user in database" },
        500,
      );
    }
  }

  return null;
}
