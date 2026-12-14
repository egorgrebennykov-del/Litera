import { getCookieUser } from "./auth.js";
import { moderateReview } from "./geminiModeration.js";
import { restUrl } from "./restBase.js";

const TABLE_URL = restUrl("feedbacks");

export async function getFeedbacks() {
  const res = await fetch(
    `${TABLE_URL}?select=id,created_at,user_id,user_first_name,user_last_name,feedback,stars,ststus,feedback_ru,feedback_en&order=created_at.desc`,
    { credentials: "same-origin" },
  );
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || "Could not load feedbacks");
  }
  return Array.isArray(data) ? data : [];
}

export async function addFeedback({
  userId = getCookieUser()?.id,
  userFirstName,
  userLastName = "",
  feedback = "",
  stars = null,
}) {
  if (!userId) {
    throw new Error("Sign in to leave a review");
  }
  const cleanFeedback = (feedback ?? "").trim();
  const validStars =
    Number.isInteger(stars) && stars >= 1 && stars <= 5 ? stars : null;

  if (!cleanFeedback && validStars === null) {
    throw new Error("Please provide review text or a star rating");
  }

  let moderation = null;
  if (cleanFeedback) {
    try {
      moderation = await moderateReview(cleanFeedback);
    } catch (err) {
      console.warn("AI moderation error in addFeedback:", err);
    }
  }

  const payload = {
    user_id: userId,
    user_first_name: (userFirstName || "Пользователь").trim(),
    user_last_name: userLastName ? userLastName.trim() : null,
    feedback: cleanFeedback,
    stars: validStars,
    ststus: moderation?.decision || "approved",
    feedback_ru: moderation?.russian_translation || cleanFeedback,
    feedback_en: moderation?.english_translation || cleanFeedback,
  };

  const res = await fetch(TABLE_URL, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || "Could not submit review");
  }
  return Array.isArray(data) ? (data[0] ?? null) : data;
}

export async function updateFeedback({
  id,
  userId = getCookieUser()?.id,
  feedback = "",
  stars = null,
}) {
  if (!id || !userId) {
    throw new Error("Cannot update review without id and user");
  }
  const cleanFeedback = (feedback ?? "").trim();
  const validStars =
    Number.isInteger(stars) && stars >= 1 && stars <= 5 ? stars : null;

  if (!cleanFeedback && validStars === null) {
    throw new Error("Please provide review text or a star rating");
  }

  let moderation = null;
  if (cleanFeedback) {
    try {
      moderation = await moderateReview(cleanFeedback);
    } catch (err) {
      console.warn("AI moderation error in updateFeedback:", err);
    }
  }

  const payload = {
    feedback: cleanFeedback,
    stars: validStars,
    ststus: moderation?.decision || "approved",
    feedback_ru: moderation?.russian_translation || cleanFeedback,
    feedback_en: moderation?.english_translation || cleanFeedback,
  };

  const params = new URLSearchParams({
    id: `eq.${id}`,
    user_id: `eq.${userId}`,
  });
  const res = await fetch(`${TABLE_URL}?${params}`, {
    method: "PATCH",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || "Could not update review");
  }
  return Array.isArray(data) ? (data[0] ?? null) : data;
}

export async function deleteFeedback({ id, userId = getCookieUser()?.id }) {
  if (!id || !userId) {
    throw new Error("Cannot delete review without id and user");
  }
  const params = new URLSearchParams({
    id: `eq.${id}`,
    user_id: `eq.${userId}`,
  });
  const res = await fetch(`${TABLE_URL}?${params}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error || "Could not delete review");
  }
  return true;
}
