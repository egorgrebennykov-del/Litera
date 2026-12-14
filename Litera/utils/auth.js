import { restUrl } from "./restBase.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

let currentSessionUser = null;

function clearLegacyUserCookie() {
  if (typeof document === "undefined") return;
  document.cookie = "user=; max-age=0; path=/; SameSite=Lax";
}

export const checkEmail = (email) => {
  const normalized = (email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(normalized)) throw new Error("Enter a valid email");
  return normalized;
};

export function generateVerificationCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

export const isLoggedIn = () =>
  Boolean(currentSessionUser && currentSessionUser.id);

export function resolveUserRoles(user) {
  if (!user) return ["user"];

  const isPrivilegedStatus =
    user.status === "privileged" ||
    user.status === "привилегированный" ||
    user.role === "privileged";

  if (!isPrivilegedStatus) {
    return ["user"];
  }

  const rawRole = user.roles ?? user.role;
  let parsedRoles = [];

  if (Array.isArray(rawRole)) {
    parsedRoles = rawRole;
  } else if (typeof rawRole === "string" && rawRole.trim()) {
    try {
      const parsed = JSON.parse(rawRole);
      if (Array.isArray(parsed)) {
        parsedRoles = parsed;
      } else if (typeof parsed === "string") {
        parsedRoles = [parsed];
      }
    } catch {
      parsedRoles = rawRole.split(",").map((r) => r.trim());
    }
  }

  const roleSet = new Set();
  roleSet.add("vip");

  for (const r of parsedRoles) {
    if (!r || typeof r !== "string") continue;
    const norm = r.trim().toLowerCase();
    if (norm === "admin" || norm === "админ" || norm === "administrator") {
      roleSet.add("admin");
    } else if (
      norm === "developer" ||
      norm === "девелопер" ||
      norm === "dev" ||
      norm === "разработчик"
    ) {
      roleSet.add("developer");
    } else if (norm === "vip" || norm === "вип") {
      roleSet.add("vip");
    }
  }

  if (roleSet.size === 0) {
    return ["vip"];
  }

  return Array.from(roleSet);
}

export function formatRoleName(role, language = "ru") {
  const norm = String(role).trim().toLowerCase();
  if (norm === "developer") return language === "ru" ? "Девелопер" : "Developer";
  if (norm === "admin") return language === "ru" ? "Админ" : "Admin";
  if (norm === "vip") return "VIP";
  return language === "ru" ? "Юзер" : "User";
}

export function formatStatusName(status, language = "ru") {
  const norm = String(status).trim().toLowerCase();
  if (norm === "privileged" || norm === "привилегированный") {
    return language === "ru" ? "Привилегированный" : "Privileged";
  }
  return language === "ru" ? "Юзер" : "User";
}

export const setUserCookie = ({
  id,
  firstName,
  lastName,
  email,
  role,
  status,
  roles,
}) => {
  if (!id) {
    currentSessionUser = null;
    clearLegacyUserCookie();
    return;
  }
  const userStatus = status || (role === "privileged" ? "privileged" : "user");
  const resolvedRoles = roles || resolveUserRoles({ role, status: userStatus });
  currentSessionUser = {
    id,
    firstName: firstName || "",
    lastName: lastName || "",
    email: email || "",
    status: userStatus,
    role: resolvedRoles[0] || "user",
    roles: resolvedRoles,
  };
  clearLegacyUserCookie();
};

export function getCookieUser() {
  return currentSessionUser;
}

export async function hydrateSession() {
  if (typeof fetch !== "function" || typeof window === "undefined") {
    return currentSessionUser;
  }
  try {
    const res = await fetch("/api/auth/me", {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) {
      currentSessionUser = null;
      clearLegacyUserCookie();
      return null;
    }
    const payload = await res.json().catch(() => null);
    if (payload?.authenticated && payload?.user?.id) {
      setUserCookie(payload.user);
      return currentSessionUser;
    }
    currentSessionUser = null;
    clearLegacyUserCookie();
    return null;
  } catch {
    return currentSessionUser;
  }
}

export async function checkEmailAvailable(email) {
  const normalized = checkEmail(email);
  const res = await fetch("/api/auth/check-email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ email: normalized }),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(payload?.error || "Server error, try again later");
  }
  if (!payload?.available) {
    throw new Error("This email is already registered");
  }
  return normalized;
}

export async function checkUserExistsForReset(email) {
  const normalized = checkEmail(email);
  const res = await fetch("/api/auth/check-email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ email: normalized }),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(payload?.error || "Server error, try again later");
  }
  if (payload?.available) {
    throw new Error("No account found with this email");
  }
  return {
    email: normalized,
    firstName: "",
  };
}

export async function sendVerificationCodeEmail({
  email,
  code,
  purpose = "signup",
  firstName = "",
  language = "ru",
}) {
  const cleanEmail = checkEmail(email);
  const cleanCode = String(code || "").trim();
  const isRu = language !== "en";
  const cleanName = (firstName || "").trim() || (isRu ? "Читатель" : "Reader");

  const subject =
    purpose === "reset"
      ? isRu
        ? `Код для смены пароля Litera: ${cleanCode}`
        : `Litera Password Reset Code: ${cleanCode}`
      : isRu
        ? `Код подтверждения регистрации Litera: ${cleanCode}`
        : `Litera Registration Verification Code: ${cleanCode}`;

  const text =
    purpose === "reset"
      ? isRu
        ? `Здравствуйте, ${cleanName}!\n\nВаш 6-значный код для восстановления и смены пароля в книжном магазине Litera:\n\n${cleanCode}\n\nВведите этот код в окне смены пароля на сайте и укажите новый пароль.\nЕсли вы не запрашивали смену пароля, просто проигнорируйте это письмо.`
        : `Hello, ${cleanName}!\n\nYour 6-digit verification code to reset your password on Litera bookstore is:\n\n${cleanCode}\n\nEnter this code in the password reset window on the website.\nIf you did not request a password reset, please ignore this email.`
      : isRu
        ? `Здравствуйте, ${cleanName}!\n\nВаш 6-значный код для подтверждения электронной почты при регистрации в книжном магазине Litera:\n\n${cleanCode}\n\nВведите этот код в окне подтверждения на сайте, чтобы завершить создание аккаунта.`
        : `Hello, ${cleanName}!\n\nYour 6-digit verification code to confirm your email on Litera bookstore is:\n\n${cleanCode}\n\nEnter this code in the verification window on the website to complete your registration.`;

  const res = await fetch("/api/email/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({
      to: cleanEmail,
      template:
        purpose === "reset" ? "password_recovery" : "registration_verification",
      data: {
        code: cleanCode,
        firstName: cleanName,
        language: isRu ? "ru" : "en",
        subject,
        text,
      },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data?.error === "EMAIL_CODE_DAILY_LIMIT") {
      throw new Error(
        isRu
          ? "Превышен дневной лимит отправки кодов на этот email. Попробуйте завтра."
          : "Daily verification code limit exceeded for this email. Please try again tomorrow.",
      );
    }
    throw new Error(
      data?.message ||
        data?.error ||
        (isRu
          ? "Не удалось отправить код подтверждения на email"
          : "Could not send verification code to email"),
    );
  }
  return { success: true };
}

export async function resetPasswordByEmail(email, newPassword) {
  const normalized = checkEmail(email);
  if (!newPassword || newPassword.length < 8) {
    throw new Error("Password must be at least 8 characters");
  }
  const response = await fetch("/api/auth/reset-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ email: normalized, newPassword }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.user) {
    throw new Error(payload?.error || "Could not update password");
  }
  setUserCookie(payload.user);
  invalidateProfileCache();
  return payload.user;
}

export function parseUserPhones(rawPhone) {
  if (!rawPhone) return [];
  if (Array.isArray(rawPhone)) {
    return rawPhone
      .map((p) =>
        typeof p === "string"
          ? p.trim()
          : (p?.phone || p?.number || "").trim(),
      )
      .filter(Boolean);
  }
  if (typeof rawPhone === "string") {
    try {
      const parsed = JSON.parse(rawPhone);
      if (Array.isArray(parsed)) {
        return parsed
          .map((p) =>
            typeof p === "string"
              ? p.trim()
              : (p?.phone || p?.number || "").trim(),
          )
          .filter(Boolean);
      }
      if (typeof parsed === "string" && parsed.trim()) {
        return [parsed.trim()];
      }
    } catch {
      // not JSON
    }
    if (rawPhone.trim()) return [rawPhone.trim()];
  }
  if (typeof rawPhone === "object") {
    const val = rawPhone.phone || rawPhone.number;
    if (typeof val === "string" && val.trim()) return [val.trim()];
  }
  return [];
}

export async function register({ firstName, lastName, email, password, phone }) {
  const normalized = checkEmail(email);
  const response = await fetch("/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({
      firstName: (firstName || "").trim(),
      lastName: (lastName || "").trim(),
      email: normalized,
      password,
      phone: phone && phone.trim() ? phone.trim() : "",
    }),
  });
  const payload = await response.json().catch(() => null);
  if (response.status === 409) {
    throw new Error("This email is already registered");
  }
  if (!response.ok || !payload?.user) {
    throw new Error(payload?.error || "Could not create the account");
  }
  setUserCookie(payload.user);
  invalidateProfileCache();
  return payload.user;
}

export async function login(email, password) {
  const identifier = (email || "").trim();
  if (!identifier || !password) {
    throw new Error("Enter an email or login");
  }
  const response = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ identifier, password }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.user) {
    throw new Error(payload?.error || "Invalid email or password");
  }
  setUserCookie(payload.user);
  invalidateProfileCache();
  return payload.user;
}

export function logout() {
  currentSessionUser = null;
  clearLegacyUserCookie();
  invalidateProfileCache();
  if (typeof fetch === "function") {
    fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
    }).catch(() => {});
  }
}

let profileCache = null;
let profileCacheExpiry = 0;
let profileInflight = null;
const PROFILE_CACHE_TTL_MS = 60_000;

export function invalidateProfileCache() {
  profileCache = null;
  profileCacheExpiry = 0;
  profileInflight = null;
}

async function fetchProfile() {
  const cookieUser = getCookieUser();
  if (!cookieUser?.id) return null;

  const response = await fetch(
    `${restUrl("user")}?select=id,firstName,lastName,email,phone,adresses,status,role&id=eq.${encodeURIComponent(cookieUser.id)}&limit=1`,
    { credentials: "same-origin" },
  );
  if (response.status === 401) {
    logout();
    return null;
  }
  const rows = response.ok ? await response.json() : [];
  const row = Array.isArray(rows) ? rows[0] : null;
  if (response.ok && !row) {
    logout();
    return null;
  }

  const phones = parseUserPhones(row?.phone);
  const primaryPhone =
    phones[0] || (typeof row?.phone === "string" ? row.phone.trim() : "");

  const userStatus =
    row?.status || (row?.role === "privileged" ? "privileged" : "user");
  const userRoles = resolveUserRoles({ status: userStatus, role: row?.role });
  const primaryRole = userRoles[0] || "user";

  setUserCookie({
    id: cookieUser.id,
    firstName: row?.firstName || cookieUser.firstName,
    lastName: row?.lastName || cookieUser.lastName || "",
    email: row?.email || cookieUser.email || "",
    status: userStatus,
    role: primaryRole,
    roles: userRoles,
  });

  return {
    id: cookieUser.id,
    firstName: cookieUser.firstName,
    lastName: "",
    email: "",
    status: userStatus,
    role: primaryRole,
    roles: userRoles,
    adresses: [],
    ...(row || {}),
    phone: primaryPhone,
    phones,
  };
}

export async function getProfile() {
  const cookieUser = getCookieUser();
  if (!cookieUser?.id) return null;
  const now = Date.now();
  if (
    profileCache &&
    profileCache.id === cookieUser.id &&
    now < profileCacheExpiry
  ) {
    return profileCache.profile;
  }
  if (profileInflight) return profileInflight;

  profileInflight = fetchProfile()
    .then((profile) => {
      profileCache = { id: cookieUser.id, profile };
      profileCacheExpiry = Date.now() + PROFILE_CACHE_TTL_MS;
      return profile;
    })
    .finally(() => {
      profileInflight = null;
    });

  return profileInflight;
}

export function isPrivileged(user) {
  const u = user ?? getCookieUser();
  if (!u) return false;
  if (u.status === "privileged" || u.status === "привилегированный") return true;
  const roles = resolveUserRoles(u);
  return roles.some(
    (r) =>
      r === "admin" ||
      r === "developer" ||
      r === "vip" ||
      r === "privileged",
  );
}

export function hasRole(user, roleName) {
  const roles = resolveUserRoles(user);
  return roles.includes(roleName.toLowerCase().trim());
}

export async function getAllUsers() {
  try {
    const res = await fetch(
      `${restUrl("user")}?select=id,created_at,firstName,lastName,email,phone,status,role&order=created_at.desc`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list.map((u) => {
      const userStatus =
        u.status || (u.role === "privileged" ? "privileged" : "user");
      const userRoles = resolveUserRoles({ status: userStatus, role: u.role });
      return {
        ...u,
        status: userStatus,
        roles: userRoles,
        role: u.role,
      };
    });
  } catch (err) {
    console.warn("Error fetching users:", err);
    return [];
  }
}

export async function updateUserStatus(userId, newStatus) {
  const setPayload = { status: newStatus };
  if (newStatus === "user") {
    setPayload.role = JSON.stringify(["user"]);
  } else if (newStatus === "privileged") {
    setPayload.role = JSON.stringify(["vip"]);
  }
  const res = await fetch(
    `${restUrl("user")}?id=eq.${encodeURIComponent(userId)}`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify(setPayload),
    },
  );
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || "Could not update user status");
  }
  return Array.isArray(data) ? data[0] : data;
}

export async function updateUserRoles(userId, newRoles) {
  let rolesArray = Array.isArray(newRoles) ? newRoles : [newRoles];
  rolesArray = rolesArray.filter(
    (r) => r === "developer" || r === "admin" || r === "vip",
  );
  if (rolesArray.length === 0) {
    rolesArray = ["vip"];
  }
  const setPayload = {
    role: JSON.stringify(rolesArray),
    status: "privileged",
  };
  const res = await fetch(
    `${restUrl("user")}?id=eq.${encodeURIComponent(userId)}`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Prefer: "return=representation",
      },
      body: JSON.stringify(setPayload),
    },
  );
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || "Could not update user roles");
  }
  return Array.isArray(data) ? data[0] : data;
}

export async function updateUserRole(userId, newRole) {
  if (newRole === "privileged" || newRole === "user") {
    return updateUserStatus(userId, newRole);
  }
  return updateUserRoles(userId, Array.isArray(newRole) ? newRole : [newRole]);
}

export async function createUserByAdmin({
  firstName,
  lastName = "",
  email,
  password,
  phone = "",
  status = "user",
  roles = ["user"],
}) {
  const res = await fetch("/api/admin/users", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      firstName,
      lastName,
      email,
      password,
      phone,
      status,
      roles,
    }),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.user) {
    throw new Error(payload?.error || "Could not create user in database");
  }
  return payload.user;
}

export async function getUserPhones(userId) {
  const id = userId ?? getCookieUser()?.id;
  if (!id) return [];
  try {
    const res = await fetch(
      `${restUrl("user")}?select=phone&id=eq.${encodeURIComponent(id)}&limit=1`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return [];
    const rows = await res.json();
    return parseUserPhones(rows?.[0]?.phone);
  } catch {
    return [];
  }
}

export async function saveUserPhone(userId, newPhone) {
  const id = userId ?? getCookieUser()?.id;
  if (!id) throw new Error("User ID is required");
  if (!newPhone || typeof newPhone !== "string" || !newPhone.trim()) {
    return await getUserPhones(id);
  }
  const cleanPhone = newPhone.trim();
  const current = await getUserPhones(id);
  const normNew = cleanPhone.replace(/[^\d+]/g, "");
  const exists = current.some((p) => p.replace(/[^\d+]/g, "") === normNew);
  if (exists) {
    return current;
  }
  const updated = [...current, cleanPhone];
  const res = await fetch(
    `${restUrl("user")}?id=eq.${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: updated }),
    },
  );
  if (!res.ok) {
    throw new Error("Could not save phone to profile");
  }
  invalidateProfileCache();
  return updated;
}

export async function deleteUserPhone(userId, phoneToDelete) {
  const id = userId ?? getCookieUser()?.id;
  if (!id) throw new Error("User ID is required");
  const current = await getUserPhones(id);
  const normDelete = phoneToDelete.replace(/[^\d+]/g, "");
  const updated = current.filter(
    (p) => p.replace(/[^\d+]/g, "") !== normDelete,
  );
  const res = await fetch(
    `${restUrl("user")}?id=eq.${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: updated }),
    },
  );
  if (!res.ok) {
    throw new Error("Could not delete phone");
  }
  invalidateProfileCache();
  return updated;
}

export async function getUserAddresses(userId) {
  const id = userId ?? getCookieUser()?.id;
  if (!id) return [];
  try {
    const res = await fetch(
      `${restUrl("user")}?select=adresses&id=eq.${encodeURIComponent(id)}&limit=1`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return [];
    const rows = await res.json();
    const raw = rows?.[0]?.adresses;
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === "object") return [raw];
    return [];
  } catch {
    return [];
  }
}

export async function saveUserAddress(userId, newAddress) {
  const id = userId ?? getCookieUser()?.id;
  if (!id) throw new Error("User ID is required");
  const current = await getUserAddresses(id);
  const addressToSave = {
    id:
      newAddress.id ||
      `addr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    recipientName: newAddress.recipientName || "",
    country: newAddress.country || "",
    city: newAddress.city || "",
    street: newAddress.street || "",
    postalCode: newAddress.postalCode || "",
    savedAt: new Date().toISOString(),
  };
  const updated = [...current, addressToSave];
  const res = await fetch(
    `${restUrl("user")}?id=eq.${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ adresses: updated }),
    },
  );
  if (!res.ok) {
    throw new Error("Could not save address to profile");
  }
  invalidateProfileCache();
  return addressToSave;
}

export async function deleteUserAddress(userId, addressId) {
  const id = userId ?? getCookieUser()?.id;
  if (!id) throw new Error("User ID is required");
  const current = await getUserAddresses(id);
  const updated = current.filter((addr) => addr.id !== addressId);
  const res = await fetch(
    `${restUrl("user")}?id=eq.${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ adresses: updated }),
    },
  );
  if (!res.ok) {
    throw new Error("Could not delete address");
  }
  invalidateProfileCache();
  return updated;
}
