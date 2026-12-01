import test from "node:test";
import assert from "node:assert/strict";

import { operatorStockSummary } from "../../src/services/car_availability_service.js";

function entry(rows) {
  return {
    remaining: new Map(rows.map(([d, remaining]) => [d, remaining])),
    held: new Map(rows.map(([d, , held]) => [d, held])),
  };
}

test("a car held by a booking today shows 0 free and 1 held", () => {
  const summary = operatorStockSummary(
    entry([
      ["2026-12-02", 0, 1],
      ["2026-12-03", 1, 0],
    ]),
    "2026-12-02"
  );
  assert.deepEqual(summary, { availableToday: 0, heldToday: 1, soldOutDates: ["2026-12-02"] });
});

test("sold-out dates include later dates and Daily Stock blocks", () => {
  const summary = operatorStockSummary(
    entry([
      ["2026-12-02", 2, 0],
      ["2026-12-05", 0, 2],
      ["2026-12-06", 0, 0],
    ]),
    "2026-12-02"
  );
  assert.equal(summary.availableToday, 2);
  assert.equal(summary.heldToday, 0);
  assert.deepEqual(summary.soldOutDates, ["2026-12-05", "2026-12-06"]);
});

test("free today never shows below zero", () => {
  const summary = operatorStockSummary(entry([["2026-12-02", -1, 2]]), "2026-12-02");
  assert.equal(summary.availableToday, 0);
  assert.equal(summary.heldToday, 2);
});

test("a listing with no entry shows nothing free", () => {
  assert.deepEqual(operatorStockSummary(undefined, "2026-12-02"), {
    availableToday: 0,
    heldToday: 0,
    soldOutDates: [],
  });
});
