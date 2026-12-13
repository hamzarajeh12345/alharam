import assert from "node:assert/strict";
import test from "node:test";
import { JobCategory } from "@prisma/client";
import { jobItemsFromText as parse } from "../src/whatsapp";

const jobItemsFromText = (text: string) => parse(text).map(({ priceDinars, category }) => ({ priceDinars, category }));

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

test("one price for an order and anyone else is split in half", () => {
  for (const text of ["اوردر وبنت السعر 10", "السعر ١٠\nاوردر و بنت من الرابية", "بنت و اوردر من اربد لعمان\nالسعر 10", "ارسال و اوردر\nالسعر 10"]) {
    assert.deepEqual(jobItemsFromText(text), [
      { priceDinars: 5, category: JobCategory.ORDER },
      { priceDinars: 5, category: JobCategory.RIDER }
    ], text);
  }
  assert.deepEqual(jobItemsFromText("اوردر وبنت السعر 5"), [
    { priceDinars: 2, category: JobCategory.ORDER },
    { priceDinars: 3, category: JobCategory.RIDER }
  ]);
  assert.deepEqual(jobItemsFromText("بنت من خلدا لاربد\nالسعر 5"), [{ priceDinars: 5, category: JobCategory.RIDER }]);
});

test("every price is its own part, typed by the lines under it", () => {
  assert.deepEqual(jobItemsFromText("السعر 5\nراكب من خلدا\nالسعر 5\nاوردر من خلدا"), [
    { priceDinars: 5, category: JobCategory.RIDER },
    { priceDinars: 5, category: JobCategory.ORDER }
  ]);
  assert.deepEqual(jobItemsFromText("السعر 10\nاوردر\nالسعر 7\nبنت"), [
    { priceDinars: 10, category: JobCategory.ORDER },
    { priceDinars: 7, category: JobCategory.RIDER }
  ]);
});
