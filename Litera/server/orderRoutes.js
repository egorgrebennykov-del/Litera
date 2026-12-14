import { isSameOriginRequest } from "./sameOrigin.js";
import { hasuraGraphQL, resolveNhostConfig } from "./hasuraProxy.js";
import {
  getVerifiedSession,
  requirePrivilegedUser,
} from "./authGuard.js";
import { validateCouponForCart } from "../utils/coupons.js";
import { isEmailJsConfigured, sendEmailJsEmail } from "./emailJsService.js";
import { SITE_BASE_URL } from "./emailJsService.js";

const PROCESSED_ORDER_KEYS = new Map();

const VALID_ORDER_STATUSES = new Set([
  "in_progress",
  "completed",
  "pending",
  "ordered",
  "shipped",
  "delivered",
  "cancelled",
]);

function parseOrderItemRef(item = {}) {
  const rawId = String(item?.id || "").trim();
  const rawBookId = String(item?.book_id || "").trim();
  const rawLink = String(item?.link || item?.url || "").trim();
  const rawTitle = String(item?.title || item?.name || "").trim();

  const tryBigIntStr = (val) => {
    const cleaned = String(val || "").trim();
    if (/^\d+$/.test(cleaned) && Number(cleaned) > 0) {
      return Number(cleaned);
    }
    return null;
  };

  let linkId = null;
  if (rawLink) {
    const m = /\/book\/(\d+)(?:$|[/?#])/i.exec(rawLink);
    if (m && m[1]) linkId = tryBigIntStr(m[1]);
  }

  const numericId =
    linkId || tryBigIntStr(rawBookId) || tryBigIntStr(rawId);

  return { numericId, title: rawTitle };
}

function calculateAuthoritativeShipping(address) {
  if (!address || typeof address !== "object") return 0;
  const hasCityOrStreet = Boolean(
    (address.city && String(address.city).trim().length > 0) ||
      (address.street && String(address.street).trim().length > 0),
  );
  return hasCityOrStreet ? 5.0 : 0;
}

export async function handleOrderRoute(
  request,
  env,
  urlObj,
  ctx,
  jsonResponse,
) {
  const { pathname } = urlObj;
  const method = request.method.toUpperCase();

  if (method === "POST" && pathname === "/api/orders") {
    if (!isSameOriginRequest(request)) {
      return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
    }

    const session = await getVerifiedSession(request, env);
    if (!session?.uid) {
      return jsonResponse({ error: "Authentication required" }, 401);
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "Invalid order request body" }, 400);
    }

    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0 || rawItems.length > 50) {
      return jsonResponse(
        { error: "Order must contain between 1 and 50 items" },
        400,
      );
    }
    for (const it of rawItems) {
      const qty = Number(it?.quantity);
      if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
        return jsonResponse({ error: "Invalid item quantity" }, 400);
      }
    }

    const addr =
      body.address && typeof body.address === "object" ? body.address : {};
    const cleanCity = String(addr.city || "").trim().slice(0, 120);
    const cleanStreet = String(addr.street || "").trim().slice(0, 240);
    const cleanPhone = String(addr.phone || "").trim().slice(0, 40);
    if (!cleanCity || !cleanStreet) {
      return jsonResponse(
        { error: "Delivery city and street are required" },
        400,
      );
    }
    if (!cleanPhone) {
      return jsonResponse({ error: "Phone number is required" }, 400);
    }

    const cleanAddress = {
      recipientName: String(addr.recipientName || "").trim().slice(0, 140),
      country: String(addr.country || "").trim().slice(0, 100),
      city: cleanCity,
      street: cleanStreet,
      postalCode: String(addr.postalCode || "").trim().slice(0, 32),
      phone: cleanPhone,
    };

    const idempotencyKey = String(body.idempotencyKey || "").trim();
    const scopedIdemKey = idempotencyKey
      ? `${session.uid}:${idempotencyKey}`
      : "";
    const couponCode = body.couponCode
      ? String(body.couponCode).trim().toUpperCase()
      : null;

    const payloadFingerprint = JSON.stringify({
      items: rawItems.map((i) => ({
        id: String(i?.id || i?.link || i?.url || i?.title || ""),
        q: Number(i.quantity),
      })),
      couponCode,
      city: cleanCity,
      street: cleanStreet,
    });

    if (scopedIdemKey && PROCESSED_ORDER_KEYS.has(scopedIdemKey)) {
      const existing = PROCESSED_ORDER_KEYS.get(scopedIdemKey);
      if (existing.pending) {
        return jsonResponse(
          { error: "Concurrent duplicate order request in progress" },
          409,
        );
      }
      if (existing.fingerprint !== payloadFingerprint) {
        return jsonResponse(
          { error: "Idempotency key reused with incompatible order contents" },
          409,
        );
      }
      return jsonResponse({ ok: true, duplicate: true, order: existing.order }, 200);
    }

    const { graphqlUrl, adminSecret } = resolveNhostConfig(env);
    if (!graphqlUrl || !adminSecret) {
      return jsonResponse({ error: "Order database unavailable" }, 503);
    }

    if (scopedIdemKey) {
      PROCESSED_ORDER_KEYS.set(scopedIdemKey, {
        pending: true,
        fingerprint: payloadFingerprint,
      });
    }

    try {
      const refs = rawItems.map((item) => ({
        item,
        ref: parseOrderItemRef(item),
      }));
      const ids = [...new Set(refs.map((r) => r.ref.numericId).filter(Boolean))];
      const missingIdTitles = [
        ...new Set(
          refs
            .filter((r) => !r.ref.numericId && r.ref.title)
            .map((r) => r.ref.title),
        ),
      ];

      if (ids.length === 0 && missingIdTitles.length === 0) {
        if (scopedIdemKey) PROCESSED_ORDER_KEYS.delete(scopedIdemKey);
        return jsonResponse(
          { error: "All order items must reference valid database book IDs" },
          400,
        );
      }

      const dbRows = [];
      if (ids.length > 0) {
        const idData = await hasuraGraphQL(
          env,
          `query OrderBooksById($ids: [bigint!]!) {
            books(where: { id: { _in: $ids } }) {
              id name price publisher image info
            }
          }`,
          { ids },
        );
        if (Array.isArray(idData?.books)) {
          dbRows.push(...idData.books);
        }
      }
      if (missingIdTitles.length > 0) {
        const titleData = await hasuraGraphQL(
          env,
          `query OrderBooksByTitle($titles: [String!]!) {
            books(where: { name: { _in: $titles } }) {
              id name price publisher image info
            }
          }`,
          { titles: missingIdTitles },
        );
        if (Array.isArray(titleData?.books)) {
          dbRows.push(...titleData.books);
        }
      }

      const byId = new Map();
      const byTitle = new Map();
      for (const r of dbRows) {
        if (r?.id != null) byId.set(Number(r.id), r);
        if (r?.name) byTitle.set(String(r.name).toLowerCase().trim(), r);
      }

      let itemsSubtotal = 0;
      const verifiedItems = [];
      for (const { item, ref } of refs) {
        const dbBook =
          (ref.numericId ? byId.get(ref.numericId) : null) ||
          (ref.title ? byTitle.get(ref.title.toLowerCase()) : null) ||
          null;
        if (!dbBook) {
          if (scopedIdemKey) PROCESSED_ORDER_KEYS.delete(scopedIdemKey);
          return jsonResponse(
            { error: "All order items must reference valid database books" },
            400,
          );
        }

        const qty = Number(item.quantity);
        const unitPrice =
          Number(dbBook.price) > 0
            ? Math.round(Number(dbBook.price) * 100) / 100
            : 5.99;
        itemsSubtotal += unitPrice * qty;

        verifiedItems.push({
          id: dbBook.id,
          title: dbBook.name,
          name: dbBook.name,
          image: item.image || dbBook.image || null,
          shop: dbBook.publisher || "Transbaltik",
          publisher: dbBook.publisher || "Transbaltik",
          link: `/book/${dbBook.id}`,
          url: `/book/${dbBook.id}`,
          price: unitPrice,
          unitPriceEur: unitPrice,
          quantity: qty,
          lineTotalEur: Number((unitPrice * qty).toFixed(2)),
        });
      }
      itemsSubtotal = Number(itemsSubtotal.toFixed(2));

      const baseShippingCost = calculateAuthoritativeShipping(cleanAddress);
      let effectiveShipping = baseShippingCost;
      let couponDeduction = 0;
      let appliedCouponSnapshot = null;
      let dbCouponToRedeem = null;

      if (couponCode) {
        const couponData = await hasuraGraphQL(
          env,
          `query LookupCouponForOrder($code: String!) {
            coupons(where: { code: { _eq: $code } }, limit: 1) {
              id code name starts_at ends_at action
            }
          }`,
          { code: couponCode },
        );
        const dbCoupon = couponData?.coupons?.[0] || null;
        const validation = validateCouponForCart({
          coupon: dbCoupon,
          itemsSubtotal,
          shippingCost: baseShippingCost,
          user: {
            id: session.uid,
            status: session.status,
            roles: session.roles,
          },
          language: body.language || "ru",
        });
        if (!validation.valid) {
          if (scopedIdemKey) PROCESSED_ORDER_KEYS.delete(scopedIdemKey);
          return jsonResponse(
            { error: validation.error || "Invalid coupon" },
            400,
          );
        }

        const isFreeShipping = Boolean(validation.isFreeShipping);
        effectiveShipping = isFreeShipping ? 0 : baseShippingCost;
        couponDeduction = Number(
          (isFreeShipping ? baseShippingCost : validation.deduction || 0).toFixed(
            2,
          ),
        );
        appliedCouponSnapshot = {
          id: dbCoupon.id,
          code: dbCoupon.code,
          name: dbCoupon.name || "",
          deduction: couponDeduction,
          isFreeShipping,
          type: dbCoupon.action?.type || null,
        };
        dbCouponToRedeem = dbCoupon;
      }

      const finalTotal = Number(
        Math.max(
          0,
          itemsSubtotal +
            effectiveShipping -
            (appliedCouponSnapshot?.isFreeShipping ? 0 : couponDeduction),
        ).toFixed(2),
      );

      const nowIso = new Date().toISOString();
      const orderNumber = `LB-${Math.floor(100000 + Math.random() * 900000)}`;
      const priceSnapshot = {
        currency: "EUR",
        itemsSubtotal,
        shippingCost: effectiveShipping,
        couponDeduction,
        finalTotal,
        calculatedAt: nowIso,
        immutable: true,
      };

      const orderContent = {
        orderNumber,
        items: verifiedItems,
        address: cleanAddress,
        itemsSubtotal,
        shippingCost: effectiveShipping,
        finalTotal,
        coupon: appliedCouponSnapshot,
        priceSnapshot,
        idempotencyKey: idempotencyKey || null,
        payloadHash: payloadFingerprint,
        createdAt: nowIso,
      };

      const insertData = await hasuraGraphQL(
        env,
        `mutation InsertOrder($obj: orders_in_progress_insert_input!) {
          insert_orders_in_progress_one(object: $obj) {
            id created_at user_id content status link
          }
        }`,
        {
          obj: {
            user_id: session.uid,
            content: orderContent,
            status: "in_progress",
          },
        },
      );

      const insertedRow = insertData?.insert_orders_in_progress_one;
      if (!insertedRow?.id) {
        if (scopedIdemKey) PROCESSED_ORDER_KEYS.delete(scopedIdemKey);
        return jsonResponse({ error: "Could not persist order" }, 502);
      }

      if (dbCouponToRedeem?.id) {
        const act = dbCouponToRedeem.action || {};
        const usedByUsers = Array.isArray(act.usedByUsers)
          ? [...act.usedByUsers]
          : [];
        if (!usedByUsers.includes(session.uid)) {
          usedByUsers.push(session.uid);
        }
        const updatedAction = {
          ...act,
          usedCount: (Number(act.usedCount) || 0) + 1,
          usedByUsers,
        };
        await hasuraGraphQL(
          env,
          `mutation RedeemOrderCoupon($id: uuid!, $action: json!) {
            update_coupons_by_pk(pk_columns: { id: $id }, _set: { action: $action }) {
              id
            }
          }`,
          { id: dbCouponToRedeem.id, action: updatedAction },
        ).catch(() => {});
      }

      const publicOrder = {
        id: insertedRow.id,
        created_at: insertedRow.created_at,
        user_id: insertedRow.user_id,
        status: insertedRow.status,
        ...orderContent,
        content: orderContent,
      };

      if (scopedIdemKey) {
        PROCESSED_ORDER_KEYS.set(scopedIdemKey, {
          pending: false,
          fingerprint: payloadFingerprint,
          order: publicOrder,
        });
      }

      const customerEmail = String(session.email || "").trim();
      if (customerEmail && isEmailJsConfigured(env)) {
        const emailPromise = sendEmailJsEmail({
          to: customerEmail,
          template: "order_confirmation",
          data: {
            customerName: cleanAddress.recipientName || session.firstName || "",
            orderId: insertedRow.id,
            orderNumber,
            orderUrl: `${urlObj?.origin || SITE_BASE_URL}/orders/current`,
            language: String(body.language || "ru"),
            items: verifiedItems.map((it) => ({
              name: it.title,
              quantity: it.quantity,
              price: `€${Number(it.lineTotalEur ?? it.price ?? 0).toFixed(2)}`,
            })),
            subtotal: `€${itemsSubtotal.toFixed(2)}`,
            shipping: `€${effectiveShipping.toFixed(2)}`,
            total: `€${finalTotal.toFixed(2)}`,
          },
          env,
        }).catch(() => {});
        if (typeof ctx?.waitUntil === "function") {
          ctx.waitUntil(emailPromise);
        }
      }

      return jsonResponse({ ok: true, order: publicOrder }, 201);
    } catch (err) {
      if (scopedIdemKey) PROCESSED_ORDER_KEYS.delete(scopedIdemKey);
      return jsonResponse(
        { error: err?.message || "Order creation failed" },
        err?.status || 500,
      );
    }
  }

  if (method === "POST" && pathname === "/api/admin/orders/status") {
    if (!isSameOriginRequest(request)) {
      return jsonResponse({ error: "Forbidden: cross-origin request" }, 403);
    }
    const auth = await requirePrivilegedUser(request, env);
    if (auth.response) return auth.response;

    const body = await request.json().catch(() => null);
    const orderId = String(body?.orderId || "").trim();
    const status = String(body?.status || "").trim().toLowerCase();

    if (!orderId) {
      return jsonResponse({ error: "orderId is required" }, 400);
    }
    if (!VALID_ORDER_STATUSES.has(status)) {
      return jsonResponse({ error: "Invalid order status" }, 400);
    }

    try {
      const data = await hasuraGraphQL(
        env,
        `mutation UpdateOrderStatusAdmin($id: uuid!, $status: String!) {
          update_orders_in_progress_by_pk(
            pk_columns: { id: $id }
            _set: { status: $status }
          ) {
            id created_at user_id content status link
          }
        }`,
        { id: orderId, status },
      );
      const updated = data?.update_orders_in_progress_by_pk;
      if (!updated) {
        return jsonResponse({ error: "Order not found" }, 404);
      }
      return jsonResponse({ ok: true, order: updated }, 200);
    } catch (err) {
      return jsonResponse(
        { error: err?.message || "Could not update order status" },
        502,
      );
    }
  }

  return null;
}

export function resetOrderIdempotencyForTests() {
  PROCESSED_ORDER_KEYS.clear();
}
