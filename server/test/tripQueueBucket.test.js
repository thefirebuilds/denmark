const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { evaluateCloseoutCompleteness } = require("../services/trips/closeoutState");
const source = fs.readFileSync(require.resolve("../routes/trips"), "utf8");
const computeQueueBucket = vm.runInNewContext(
  source.slice(source.indexOf("function computeQueueBucket("), source.indexOf("function sortTrips(")) + "\ncomputeQueueBucket",
  { evaluateCloseoutCompleteness }
);
const now = Date.now();
const trip = { trip_start: new Date(now - 3600000).toISOString(), trip_end: new Date(now + 86400000).toISOString() };

test("scheduled pickup alone cannot move a reservation into the in-trip queue", async () => {
  const { isRoutineInProgressTrip, isInProgressQueueTrip, isPickupConfirmationOverdue } = await import("../../src/utils/tripUtils.js");
  for (const [workflow_stage, expected] of [
    ["booked", "unconfirmed"], ["confirmed", "upcoming"], ["ready_for_handoff", "upcoming"],
    ["check_in", "needs_closeout"], ["awaiting_expenses", "needs_closeout"], ["complete", "closed"],
    ["canceled", "canceled"], [null, "upcoming"],
  ]) {
    const row = { ...trip, workflow_stage, status: "started", queue_bucket: "in_progress" };
    assert.equal(computeQueueBucket(row), expected, workflow_stage);
    assert.equal(isInProgressQueueTrip(row), false);
    assert.equal(isRoutineInProgressTrip(row), false);
  }
  assert.equal(isPickupConfirmationOverdue({ ...trip, workflow_stage: "confirmed", status: "started" }), true);
});

test("only routine active rentals collapse, while urgent returns and collisions stay visible", async () => {
  const { isRoutineInProgressTrip, isInProgressQueueTrip } = await import("../../src/utils/tripUtils.js");
  const active = { ...trip, workflow_stage: "in_progress", status: "confirmed", queue_bucket: "in_progress" };
  assert.equal(computeQueueBucket(active), "in_progress");
  assert.equal(isRoutineInProgressTrip(active), true);
  for (const variant of [{ collision_event_count: 1 }, { trip_end: new Date(now + 3600000) }, { trip_end: new Date(now - 3600000) }]) {
    const row = { ...active, ...variant };
    assert.equal(computeQueueBucket(row), "in_progress");
    assert.equal(isInProgressQueueTrip(row), true);
    assert.equal(isRoutineInProgressTrip(row), false);
  }
  for (const variant of [{ returned_at: new Date(now) }, { closed_out: true }, { status: "canceled" }]) {
    const row = { ...active, ...variant };
    assert.notEqual(computeQueueBucket(row), "in_progress");
    assert.equal(isInProgressQueueTrip(row), false);
  }
});
