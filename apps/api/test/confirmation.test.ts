import assert from "node:assert/strict";
import test from "node:test";
import { isConfirmation } from "../src/whatsapp";

test("تم, TM and a bare price of any amount mean taking the order", () => {
  for (const text of ["تم", "تممم", "تم ✔️", "TM", "tm", "Tm!", "15", "٧", "25", "١٥", "السعر 15", "السعر ٢٠", "15 دنانير"]) {
    assert.equal(isConfirmation(text), true, text);
  }
});

test("other replies are not a confirmation", () => {
  for (const text of ["تم اول راكب", "خاصك", "متاح", "0791234567", "السعر 15 من اربد لعمان"]) {
    assert.equal(isConfirmation(text), false, text);
  }
});
