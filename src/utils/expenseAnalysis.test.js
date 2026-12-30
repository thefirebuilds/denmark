import test from "node:test";
import assert from "node:assert/strict";
import { analyzeExpenses } from "./expenseAnalysis.js";

test("expense analysis includes the full window, groups spelling variants and compares equal amounts in cents", () => {
  const rows = Array.from({ length: 105 }, () => ({ category: "Cleaning", vendor: "Shop", total_amount: 0.1 }));
  rows.push({ category: " cleaning ", vendor: "SHOP ", total_amount: 1.25 },
    { category: "Fuel", vendor: "Shop", total_amount: 2.5 },
    { category: "Fuel", vendor: "Other", total_amount: 3 });
  const result = analyzeExpenses(rows, [{ category: "Cleaning", vendor: "Shop", total_amount: 10 }]);
  assert.equal(result.amount, 1725);
  assert.equal(result.category[0].count, 106);
  assert.equal(result.category[0].change, 175);
  assert.equal(result.vendor[0].amount, 1425);
  const filtered = analyzeExpenses(rows, [], { category: "fuel", vendor: "shop" });
  assert.equal(filtered.amount, 250);
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.vendor.length, 2);
  assert.equal(filtered.category.length, 2);
  assert.equal(filtered.change, 250);
});

test("credits reduce net expense, missing labels stay visible, all-time omits comparisons", () => {
  const result = analyzeExpenses([{ total_amount: 8 }, { total_amount: -2, vendor: "Refund" }], null);
  assert.equal(result.amount, 600);
  assert.equal(result.change, null);
  assert.equal(result.category[0].name, "Uncategorized");
  assert.equal(result.vendor[0].name, "Unknown vendor");
  assert.deepEqual(result.vendor.map(row => row.share), [1, 0]);
  assert.equal(analyzeExpenses([{ total_amount: -5 }], []).category[0].share, 0);
  assert.deepEqual(analyzeExpenses([], null).items, []);
});
