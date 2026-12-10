import assert from "node:assert/strict";
import test from "node:test";
import { hasSufficientCaptainReplyBalance, normalizePhone, phoneFromChatId } from "../src/money";

test("keeps 1 JOD reserved after the commission is taken", () => {
  assert.equal(hasSufficientCaptainReplyBalance(-1, 0), false);
  assert.equal(hasSufficientCaptainReplyBalance(1000, 0), false);
  assert.equal(hasSufficientCaptainReplyBalance(1001, 0), true);
  // 1 JOD reserve with a 0.75 rider commission needs 1.75 JOD.
  assert.equal(hasSufficientCaptainReplyBalance(1749, 750), false);
  assert.equal(hasSufficientCaptainReplyBalance(1750, 750), true);
  assert.equal(hasSufficientCaptainReplyBalance(1999, 1000), false);
  assert.equal(hasSufficientCaptainReplyBalance(2000, 1000), true);
});
test("normalizes Jordanian phone numbers written in Arabic, Persian, or Western digits", () => {
  assert.equal(normalizePhone("0790139839"), "962790139839");
  assert.equal(normalizePhone("٠٧٩٠١٣٩٨٣٩"), "962790139839");
  assert.equal(normalizePhone("۰۷۹۰۱۳۹۸۳۹"), "962790139839");
  assert.equal(phoneFromChatId("٠٧٩٠١٣٩٨٣٩@s.whatsapp.net"), "962790139839");
});
