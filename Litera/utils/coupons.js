import { restUrl } from "./restBase.js";

const TABLE_URL = restUrl("coupons");

export async function getAllCoupons() {
  try {
    const res = await fetch(
      `${TABLE_URL}?select=id,created_at,starts_at,ends_at,code,name,action&order=created_at.desc`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn("Error fetching coupons:", err);
    return [];
  }
}

export async function getCouponByCode(code) {
  if (!code || typeof code !== "string") return null;
  const cleanCode = code.trim().toUpperCase();
  try {
    const res = await fetch(
      `${TABLE_URL}?select=id,created_at,starts_at,ends_at,code,name,action&code=eq.${encodeURIComponent(cleanCode)}&limit=1`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data) ? (data[0] ?? null) : null;
  } catch (err) {
    console.warn("Error fetching coupon by code:", err);
    return null;
  }
}

export async function createCoupon({ code, name, starts_at, ends_at, action }) {
  const res = await fetch(TABLE_URL, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify({
      code: code.trim().toUpperCase(),
      name: name ? name.trim() : "",
      starts_at: starts_at || new Date().toISOString(),
      ends_at: ends_at || null,
      action: action || { type: "percent", percent: 10 },
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || "Failed to create coupon");
  }
  return Array.isArray(data) ? data[0] : data;
}

export async function deleteCoupon(couponId) {
  const res = await fetch(
    `${TABLE_URL}?id=eq.${encodeURIComponent(couponId)}`,
    {
      method: "DELETE",
      credentials: "same-origin",
    },
  );
  if (!res.ok) {
    throw new Error("Failed to delete coupon");
  }
  return true;
}

/**
 * Validates whether a coupon can be applied to a given cart state.
 * Pure helper shared cleanly between frontend preview and server-side POST /api/orders.
 */
export function validateCouponForCart({
  coupon,
  itemsSubtotal = 0,
  shippingCost = 0,
  user = null,
  language = "ru",
}) {
  if (!coupon || !coupon.action) {
    return {
      valid: false,
      error: language === "ru" ? "Купон не найден" : "Coupon not found",
      deduction: 0,
    };
  }

  const now = new Date();
  if (coupon.starts_at && new Date(coupon.starts_at) > now) {
    return {
      valid: false,
      error:
        language === "ru"
          ? "Срок действия купона еще не наступил"
          : "Coupon is not active yet",
      deduction: 0,
    };
  }

  if (coupon.ends_at && new Date(coupon.ends_at) < now) {
    return {
      valid: false,
      error:
        language === "ru"
          ? "Срок действия купона истек"
          : "Coupon has expired",
      deduction: 0,
    };
  }

  const act = coupon.action || {};

  const target = act.target || {};
  if (
    target.applyToAll === false &&
    Array.isArray(target.userIds) &&
    target.userIds.length > 0
  ) {
    if (!user || !user.id || !target.userIds.includes(user.id)) {
      return {
        valid: false,
        error:
          language === "ru"
            ? "Этот купон недоступен для вашего аккаунта"
            : "This coupon is not available for your account",
        deduction: 0,
      };
    }
  }

  const usageType =
    act.usageType || (act.maxUses === 1 ? "single" : "unlimited");
  const usedCount = Number(act.usedCount) || 0;
  const usedByUsers = Array.isArray(act.usedByUsers) ? act.usedByUsers : [];

  if (usageType === "single") {
    if (usedCount >= 1) {
      return {
        valid: false,
        error:
          language === "ru"
            ? "Этот купон одноразовый и уже был использован"
            : "This single-use coupon has already been used",
        deduction: 0,
      };
    }
    if (user && user.id && usedByUsers.includes(user.id)) {
      return {
        valid: false,
        error:
          language === "ru"
            ? "Вы уже использовали этот купон"
            : "You have already used this coupon",
        deduction: 0,
      };
    }
  } else if (usageType === "limited") {
    const maxUses = Number(act.maxUses) || 1;
    if (usedCount >= maxUses) {
      return {
        valid: false,
        error:
          language === "ru"
            ? `Лимит использований данного купона исчерпан (максимум ${maxUses})`
            : `This coupon's usage limit has been reached (max ${maxUses})`,
        deduction: 0,
      };
    }
  }

  const applyWithShipping = Boolean(
    act.applyToShipping === true || act.applyScope === "with_shipping",
  );
  const baseOrderAmount = applyWithShipping
    ? itemsSubtotal + shippingCost
    : itemsSubtotal;

  if (act.minAmount != null && act.minAmount !== "") {
    const min = Number(act.minAmount);
    if (!isNaN(min) && min > 0 && baseOrderAmount < min) {
      return {
        valid: false,
        error:
          language === "ru"
            ? `Минимальная сумма заказа для этого купона: ${min.toFixed(2)} €`
            : `Minimum order amount for this coupon is ${min.toFixed(2)} €`,
        deduction: 0,
      };
    }
  }

  let deduction = 0;
  let isFreeShipping = false;
  let discountDescription = "";

  if (act.type === "free_shipping") {
    isFreeShipping = true;
    deduction = shippingCost;
    discountDescription =
      language === "ru"
        ? `Бесплатная доставка (экономия ${shippingCost.toFixed(2)} €)`
        : `Free Shipping (save ${shippingCost.toFixed(2)} €)`;
  } else if (act.type === "percent") {
    const percent = Math.min(100, Math.max(0, Number(act.percent) || 0));
    const raw = (baseOrderAmount * percent) / 100;
    const max = Number(act.maxAmount);
    deduction = !isNaN(max) && max > 0 ? Math.min(raw, max) : raw;
    deduction = Math.min(deduction, itemsSubtotal + shippingCost);
    discountDescription =
      language === "ru"
        ? `Скидка ${percent}% (-${deduction.toFixed(2)} €)${applyWithShipping ? " (с доставкой)" : ""}`
        : `Discount ${percent}% (-${deduction.toFixed(2)} €)${applyWithShipping ? " (with shipping)" : ""}`;
  } else if (act.type === "fixed") {
    const fixed = Math.max(0, Number(act.amount) || 0);
    deduction = Math.min(fixed, baseOrderAmount);
    discountDescription =
      language === "ru"
        ? `Скидка ${fixed.toFixed(2)} €${applyWithShipping ? " (с доставкой)" : ""}`
        : `Discount ${fixed.toFixed(2)} €${applyWithShipping ? " (with shipping)" : ""}`;
  } else if (act.type === "gift") {
    deduction = 0;
    const giftTitle =
      act.gift?.name || act.name || (language === "ru" ? "Подарок" : "Gift");
    discountDescription = `🎁 ${giftTitle}`;
  }

  return {
    valid: true,
    deduction,
    isFreeShipping,
    applyWithShipping,
    discountDescription,
    action: act,
  };
}

export async function redeemCoupon(couponId, userId = null) {
  if (!couponId) return null;
  try {
    const res = await fetch(
      `${TABLE_URL}?select=id,action&id=eq.${encodeURIComponent(couponId)}&limit=1`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return null;
    const rows = await res.json();
    const coupon = Array.isArray(rows) ? rows[0] : null;
    if (!coupon) return null;

    const action = coupon.action || {};
    const usedCount = (Number(action.usedCount) || 0) + 1;
    const usedByUsers = Array.isArray(action.usedByUsers)
      ? [...action.usedByUsers]
      : [];
    if (userId && !usedByUsers.includes(userId)) {
      usedByUsers.push(userId);
    }

    const updatedAction = {
      ...action,
      usedCount,
      usedByUsers,
    };

    const patchRes = await fetch(
      `${TABLE_URL}?id=eq.${encodeURIComponent(couponId)}`,
      {
        method: "PATCH",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        body: JSON.stringify({ action: updatedAction }),
      },
    );
    if (!patchRes.ok) return null;
    const patched = await patchRes.json();
    return Array.isArray(patched) ? (patched[0] ?? null) : patched;
  } catch (err) {
    console.warn("Error redeeming coupon:", err);
    return null;
  }
}
