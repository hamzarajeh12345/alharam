import assert from "node:assert/strict";
import test from "node:test";
import { JobCategory } from "@prisma/client";
import { jobItemsFromText } from "../src/whatsapp";

test("every form of اوردر is read as an order", () => {
  for (const text of ["اوردر 5", "الاوردر 5", "اوردرين 10", "اوردرات 6", "الاوردرات 7", "أوردر ٥", "الأوردرات: 8", "اوردرـ 5"]) {
    const items = jobItemsFromText(text);
    assert.equal(items.length, 1, text);
    assert.equal(items[0].category, JobCategory.ORDER, text);
  }
});

test("an order post whose price is on another line is still an order", () => {
  assert.deepEqual(jobItemsFromText("اوردر من مطعم الكرم\nالسعر 6"), [{ priceDinars: 6, category: JobCategory.ORDER }]);
  assert.deepEqual(jobItemsFromText("الاوردرات\nمن الجبيهة لخلدا\nالتوصيل ٤"), [{ priceDinars: 4, category: JobCategory.ORDER }]);
});

test("an order without a price is charged the minimum", () => {
  assert.deepEqual(jobItemsFromText("اوردر من مطعم الكرم للجامعة"), [{ priceDinars: 1, category: JobCategory.ORDER }]);
  assert.deepEqual(jobItemsFromText("الاوردرات"), [{ priceDinars: 1, category: JobCategory.ORDER }]);
});

test("riders stay riders, also next to orders", () => {
  assert.deepEqual(jobItemsFromText("راكب من عمان لاربد\nالسعر 7"), [{ priceDinars: 7, category: JobCategory.RIDER }]);
  assert.deepEqual(jobItemsFromText("راكب 5\nاوردر 6"), [
    { priceDinars: 5, category: JobCategory.RIDER },
    { priceDinars: 6, category: JobCategory.ORDER }
  ]);
  assert.deepEqual(jobItemsFromText("مرحبا شباب"), []);
});
