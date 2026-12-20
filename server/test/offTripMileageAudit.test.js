const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const { toNumber, roundNumber, clampNonNegative } = require("../services/metrics/metricHelpers");

const code = fs.readFileSync(require.resolve("../services/metrics/vehicleMetricsService"), "utf8");
const context = vm.createContext({ toNumber, roundNumber, clampNonNegative, isTripActiveAtRangeEnd: () => false });
vm.runInContext(code.slice(code.indexOf("function getTripSortTime("), code.indexOf("function buildSegmentAuditKey(")), context);
const { calculateTripOffTripAudit, calculateTripOffTripMiles } = context;
const john = { id: 1, guest_name: "John", trip_start: "2026-11-24T10:00:00-06:00", trip_end: "2026-11-29T10:00:00-06:00",
  starting_odometer: 141573, ending_odometer: 141864 };
const margaret = { id: 2, guest_name: "Margaret", trip_start: "2026-11-29T12:00:00-06:00", trip_end: "2026-12-14T12:00:00-06:00",
  starting_odometer: 141893, ending_odometer: 142794 };
const ashley = { id: 3, guest_name: "Ashley", trip_start: "2026-12-14T21:00:00-06:00", trip_end: "2026-12-18T17:30:00-06:00",
  starting_odometer: 142840, ending_odometer: 143260 };
const miles = audit => Array.from(audit.segments, segment => segment.off_trip_miles);

test("Margaret's 901 rental miles are excluded from Neenah's off-trip gaps", () => {
  const trips = [ashley, john, margaret];
  const audit = calculateTripOffTripAudit(trips);
  assert.deepEqual(miles(audit), [29, 46]);
  assert.equal(calculateTripOffTripMiles(trips).offTripMiles, 75);
  assert.equal(audit.segments[1].previous_trip_id, margaret.id);
});

test("a trip with missing readings never turns an intervening rental into an off-trip segment", () => {
  for (const broken of [
    { ...margaret, starting_odometer: null, ending_odometer: null },
    { ...margaret, ending_odometer: null },
    { ...margaret, starting_odometer: 143000 },
  ]) {
    const trips = [john, broken, ashley];
    const audit = calculateTripOffTripAudit(trips);
    assert.equal(audit.skippedTrips.length, 1);
    assert.ok(audit.segments.every(segment => segment.previous_trip_id !== john.id || segment.next_trip_id !== ashley.id));
    assert.ok(calculateTripOffTripMiles(trips).offTripMiles <= 29);
  }
});

test("when only Margaret's start is missing, her recorded checkout still anchors Ashley's gap", () => {
  const audit = calculateTripOffTripAudit([john, { ...margaret, starting_odometer: null }, ashley]);
  assert.deepEqual(miles(audit), [46]);
  assert.equal(audit.segments[0].previous_trip_id, margaret.id);
  assert.equal(audit.skippedTrips[0].reason, "missing starting odometer");
});

test("overlapping scheduled windows require an observed return boundary before counting a gap", () => {
  const overlapping = { ...margaret, trip_start: "2026-11-29T09:00:00-06:00" };
  assert.deepEqual(miles(calculateTripOffTripAudit([john, overlapping])), []);
  assert.deepEqual(miles(calculateTripOffTripAudit([
    { ...john, returned_at: "2026-11-29T08:00:00-06:00" }, overlapping,
  ])), [29]);
});
