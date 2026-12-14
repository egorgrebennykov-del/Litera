import { getCookieUser, logout } from "./auth.js";
import getExchangeRate, { DEFAULT_RATE } from "./getExchangeRate.js";
import { restUrl } from "./restBase.js";

const TABLE_URL = restUrl("cart");

async function getRate() {
  try {
    const rate = await getExchangeRate();
    if (Number.isFinite(rate) && rate > 0) return rate;
  } catch {
    // fallback below
  }
  return DEFAULT_RATE;
}

function requireUserId(userId) {
  const id = userId ?? getCookieUser()?.id;
  if (!id) throw new Error("Sign in to use your cart");
  return id;
}

async function fetchCartJson(url, init = {}) {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const payload = await res.json().catch(() => null);
  if (res.status === 401) {
    logout();
    throw new Error("Your session has expired. Please sign in again.");
  }
  if (!res.ok) {
    throw new Error(
      payload?.error || payload?.message || "Could not access the cart",
    );
  }
  return payload;
}

export async function getCart(userId = getCookieUser()?.id) {
  const id = requireUserId(userId);
  const params = new URLSearchParams({
    select: "id,link,price,user_id,image,title,shop,quantity",
    user_id: `eq.${id}`,
    order: "id.desc",
  });
  const rows = await fetchCartJson(`${TABLE_URL}?${params}`);
  return Array.isArray(rows) ? rows : [];
}

export async function getCartItem(url, userId = getCookieUser()?.id) {
  const id = requireUserId(userId);
  const params = new URLSearchParams({
    select: "id",
    user_id: `eq.${id}`,
    link: `eq.${url}`,
    limit: "1",
  });
  const rows = await fetchCartJson(`${TABLE_URL}?${params}`);
  return Array.isArray(rows) ? (rows[0] ?? null) : null;
}

export async function hasCartItem(url, userId = getCookieUser()?.id) {
  return Boolean(await getCartItem(url, userId));
}

export async function addToCart(book, userId = getCookieUser()?.id) {
  const id = requireUserId(userId);
  let rawPrice = Number(book.price);
  if (!Number.isFinite(rawPrice)) rawPrice = 0;

  let finalPrice = rawPrice;
  if (book.currency === "RUB" || (book.currency !== "EUR" && finalPrice > 100)) {
    const rate = await getRate();
    finalPrice = Math.round((finalPrice / rate) * 100) / 100;
  } else {
    finalPrice = Math.round(finalPrice * 100) / 100;
  }

  const bookUrl = book.url || (book.id ? `/book/${book.id}` : "");

  const existingParams = new URLSearchParams({
    select: "id,link,price,user_id,image,title,shop,quantity",
    user_id: `eq.${id}`,
    link: `eq.${bookUrl}`,
    limit: "1",
  });
  const existing = await fetchCartJson(`${TABLE_URL}?${existingParams}`);
  if (Array.isArray(existing) && existing.length > 0) {
    return existing[0];
  }

  const inserted = await fetchCartJson(TABLE_URL, {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      link: bookUrl,
      price: finalPrice > 0 ? finalPrice : 5.99,
      user_id: id,
      image: book.image || null,
      title: book.title || book.name,
      shop: book.publisher || book.store || book.shop || "Transbaltik",
      quantity: Math.max(1, Math.floor(Number(book.quantity) || 1)),
    }),
  });
  return Array.isArray(inserted) ? (inserted[0] ?? null) : inserted;
}

export async function updateCartQuantity(
  cartItemId,
  quantity,
  userId = getCookieUser()?.id,
) {
  const id = requireUserId(userId);
  const nextQuantity = Math.max(1, Math.floor(Number(quantity) || 1));
  const params = new URLSearchParams({
    id: `eq.${cartItemId}`,
    user_id: `eq.${id}`,
  });
  await fetchCartJson(`${TABLE_URL}?${params}`, {
    method: "PATCH",
    body: JSON.stringify({ quantity: nextQuantity }),
  });
  return nextQuantity;
}

export async function removeFromCart(cartItemId, userId = getCookieUser()?.id) {
  const id = requireUserId(userId);
  const params = new URLSearchParams({
    id: `eq.${cartItemId}`,
    user_id: `eq.${id}`,
  });
  await fetchCartJson(`${TABLE_URL}?${params}`, {
    method: "DELETE",
  });
}

export async function clearCart(userId = getCookieUser()?.id) {
  const id = requireUserId(userId);
  const params = new URLSearchParams({
    user_id: `eq.${id}`,
  });
  await fetchCartJson(`${TABLE_URL}?${params}`, {
    method: "DELETE",
  });
}
