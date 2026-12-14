/**
 * 30-day message retention utilities for both AI assistant (Litera)
 * and admin <-> user inquiry chats.
 */

export const MESSAGE_TTL_DAYS = 30;
export const MESSAGE_TTL_MS = MESSAGE_TTL_DAYS * 24 * 60 * 60 * 1000;

/**
 * Returns true if the message has a valid timestamp and is >= 30 days old.
 */
export function isMessageExpired(msg, nowMs = Date.now()) {
  if (!msg || !msg.timestamp) return false;
  const ts = Date.parse(msg.timestamp);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts >= MESSAGE_TTL_MS;
}

/**
 * Filters out messages that are >= 30 days old.
 */
export function pruneExpiredMessages(
  messages,
  { nowMs = Date.now(), preserveIds = [] } = {},
) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages: [], removedCount: 0 };
  }

  const preserveSet = new Set(preserveIds);
  const kept = [];
  let removedCount = 0;

  for (const msg of messages) {
    if (msg && preserveSet.has(msg.id)) {
      kept.push(msg);
      continue;
    }
    if (isMessageExpired(msg, nowMs)) {
      removedCount += 1;
    } else {
      kept.push(msg);
    }
  }

  return { messages: kept, removedCount };
}
