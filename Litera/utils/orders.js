import { getCookieUser } from "./auth.js";
import { restUrl } from "./restBase.js";

const TABLE_URL = restUrl("orders_in_progress");

export async function createOrderInProgress({
  items,
  address,
  coupon = null,
  idempotencyKey = null,
  language = "ru",
}) {
  const response = await fetch("/api/orders", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      items: Array.isArray(items)
        ? items.map((i) => ({
            id: i.id || null,
            book_id: i.book_id || null,
            link: i.link || i.url || "",
            title: i.title || i.name || "",
            image: i.image || null,
            quantity: Number(i.quantity) || 1,
          }))
        : [],
      address,
      couponCode: coupon?.code || null,
      idempotencyKey: idempotencyKey || null,
      language,
    }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.order) {
    throw new Error(payload?.error || "Failed to submit order");
  }
  return payload.order;
}

export async function getUserOrders(userId) {
  const id = userId ?? getCookieUser()?.id;
  if (!id) return [];
  try {
    const params = new URLSearchParams({
      select: "id,created_at,user_id,content,status,link",
      user_id: `eq.${id}`,
      order: "created_at.desc",
    });
    const res = await fetch(`${TABLE_URL}?${params}`, {
      credentials: "same-origin",
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn("Error fetching user orders:", err);
    return [];
  }
}

export async function getCurrentOrders(userId) {
  const all = await getUserOrders(userId);
  return all.filter((o) => {
    const s = (o.status || "in_progress").toLowerCase();
    return s !== "completed" && s !== "delivered";
  });
}

export async function getCompletedOrders(userId) {
  const all = await getUserOrders(userId);
  return all.filter((o) => {
    const s = (o.status || "").toLowerCase();
    return s === "completed" || s === "delivered";
  });
}

export async function getAllOrdersAdmin() {
  try {
    const params = new URLSearchParams({
      select: "id,created_at,user_id,content,status,link",
      order: "created_at.desc",
    });
    const res = await fetch(`${TABLE_URL}?${params}`, {
      credentials: "same-origin",
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn("Error fetching all orders:", err);
    return [];
  }
}

export async function updateOrderStatus(orderId, newStatus) {
  const res = await fetch("/api/admin/orders/status", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ orderId, status: newStatus }),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.order) {
    throw new Error(payload?.error || "Could not update order status");
  }
  return payload.order;
}
