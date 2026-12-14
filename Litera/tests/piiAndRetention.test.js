import test from "node:test";
import assert from "node:assert/strict";
import {
  redactPiiForExternalAi,
  isExternalAiDisabled,
} from "../server/piiRedaction.js";
import {
  MESSAGE_TTL_DAYS,
  MESSAGE_TTL_MS,
  isMessageExpired,
  pruneExpiredMessages,
} from "../utils/messageRetention.js";

test("redactPiiForExternalAi redacts emails, phones, order IDs, cards, addresses, and session secrets", () => {
  const input =
    "Клиент test.user@mail.ru, тел. +371 29123456, заказ LB-987654, карта 4111 1111 1111 1111, адрес ул. Пушкина 10, cookie litera_session=abc.xyz";
  const redacted = redactPiiForExternalAi(input);

  assert.ok(!redacted.includes("test.user@mail.ru"));
  assert.ok(!redacted.includes("29123456"));
  assert.ok(!redacted.includes("LB-987654"));
  assert.ok(!redacted.includes("4111 1111 1111 1111"));
  assert.ok(!redacted.includes("ул. Пушкина 10"));
  assert.ok(!redacted.includes("abc.xyz"));

  assert.match(redacted, /\[REDACTED_EMAIL\]/);
  assert.match(redacted, /\[REDACTED_PHONE\]/);
  assert.match(redacted, /\[REDACTED_ORDER_ID\]/);
  assert.match(redacted, /\[REDACTED_CARD\]/);
  assert.match(redacted, /\[REDACTED_ADDRESS\]/);
  assert.match(redacted, /\[REDACTED_SECRET\]/);
});

test("redactPiiForExternalAi preserves catalog book IDs, years, and book prices", () => {
  const catalogText =
    "Посоветуйте книгу 2024 года /book/35544 до 15.99 EUR издательства МИФ";
  assert.equal(redactPiiForExternalAi(catalogText), catalogText);
});

test("isExternalAiDisabled honors DISABLE_EXTERNAL_AI flag", () => {
  assert.equal(isExternalAiDisabled({ DISABLE_EXTERNAL_AI: "true" }), true);
  assert.equal(isExternalAiDisabled({ DISABLE_EXTERNAL_AI: true }), true);
  assert.equal(isExternalAiDisabled({ DISABLE_EXTERNAL_AI: "false" }), false);
  assert.equal(isExternalAiDisabled({}), false);
});

test("30-day message retention expires stale messages while keeping fresh & preserved ones", () => {
  assert.equal(MESSAGE_TTL_DAYS, 30);
  const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
  const freshIso = new Date(nowMs - 5 * 24 * 60 * 60 * 1000).toISOString();
  const expiredIso = new Date(nowMs - MESSAGE_TTL_MS - 1000).toISOString();

  assert.equal(isMessageExpired({ id: "1", timestamp: freshIso }, nowMs), false);
  assert.equal(isMessageExpired({ id: "2", timestamp: expiredIso }, nowMs), true);

  const result = pruneExpiredMessages(
    [
      { id: "welcome", timestamp: expiredIso },
      { id: "old-msg", timestamp: expiredIso },
      { id: "fresh-msg", timestamp: freshIso },
    ],
    { nowMs, preserveIds: ["welcome"] },
  );

  assert.equal(result.removedCount, 1);
  assert.deepEqual(
    result.messages.map((m) => m.id),
    ["welcome", "fresh-msg"],
  );
});
