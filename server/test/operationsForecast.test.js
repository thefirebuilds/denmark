const assert = require("node:assert/strict");
const test = require("node:test");
const { DateTime } = require("luxon");
const { runForecast, defaults, quantile, bounds, normalizeConfig } = require("../services/metrics/operationsForecastEngine");
const { briefing, compareScenario } = require("../services/metrics/operationsForecastService");

const ZONE = "America/Chicago";
const local = value => DateTime.fromISO(value, { zone: ZONE });
const now = local("2026-12-16T08:00").toMillis();
const vehicle = { id: "1", name: "Belle", eligible: true, onboarding_date: "2026-01-01" };
const rules = { confirmed: true, advanceHours: 0, minHours: 1, maxHours: 720, bufferHours: 0, airport: true };
const wide = { capacity: 24, windows: [["00:00", "24:00"]], unavailable: [] };
const config = { ...defaults, iterations: 100, weekdays: Array(7).fill(wide), contingencyMinutes: 0, listingRules: { 1: rules } };
const trip = (id, start, end, fields = {}) => ({ id, vehicle_id: "1", vehicle_name: "Belle", trip_start: start, trip_end: end, ...fields });
const history = Array.from({ length: 49 }, (_, i) => {
  const booked = local("2026-12-15T12:00").minus({ days: i });
  const start = booked.plus({ hours: 2 });
  return trip(i + 10, start.toISO(), start.plus({ hours: 18 }).toISO(), { booked_at: booked.toISO() });
});
const future = trip(1, "2026-12-16T12:00:00-06:00", "2026-12-17T16:00:00-06:00");
const run = (changes = {}, options = {}) => runForecast({ now, config, vehicles: [vehicle], trips: [], ...changes }, { horizon: "7d", ...options });

test("zero and sparse history leave the committed schedule available", () => {
  for (const trips of [[future], [future, ...history.slice(0, 4)]]) {
    const result = run({ trips });
    assert.equal(result.coverage.predictionAvailable, false);
    assert.equal(result.daily[0].departures, 1);
    assert.equal(result.daily[1].returns, 1);
    assert.ok(result.executive.committed > 0);
    assert.deepEqual(result.distribution, [[0, 1]]);
  }
});

test("predictions are reproducible for a completely idle fleet and preserve booking lead times", () => {
  const input = { trips: history };
  const a = run(input, { seed: 12 });
  assert.deepEqual(a, run(input, { seed: 12 }));
  assert.equal(a.coverage.predictionAvailable, true);
  assert.equal(a.executive.idle, 1);
  assert.ok(a.executive.departureVolume > 0);
  assert.equal(a.history.lead.p50, 2);
  assert.equal(a.history.bookingHours[12], 49);
  assert.equal(a.history.startHours[14], 49);
  assert.equal(a.distribution.reduce((sum, [, value]) => sum + value, 0), 1);
});

test("booked, snoozed, blocked or unverified vehicles receive no overlapping predictions", () => {
  const occupied = { ...future, trip_start: "2026-12-15T12:00:00-06:00", trip_end: "2027-01-15T12:00:00-06:00" };
  for (const changes of [
    { trips: [...history, occupied] },
    { vehicles: [{ ...vehicle, blocked: true }], trips: history },
    { config: { ...config, listingRules: { 1: { ...rules, snoozed: true } } }, trips: history },
    { config: { ...config, listingRules: {} }, trips: history },
  ]) {
    assert.equal(run(changes).executive.departureVolume, 0);
  }
});

test("minimum advance and rental duration, blackout dates and turnaround eliminate incompatible bookings", () => {
  const scenarios = [
    { advanceHours: 3 },
    { minHours: 24 },
    { blackoutDates: Array.from({ length: 7 }, (_, i) => local("2026-12-16").plus({ days: i }).toISODate()) },
    { bufferHours: 168 },
  ];
  for (const restrictions of scenarios) {
    const result = run({ trips: history, config: { ...config, listingRules: { 1: { ...rules, ...restrictions } } } });
    assert.equal(result.executive.departureVolume, 0, JSON.stringify(restrictions));
  }
});

test("missing ownership history uses a labeled fallback and retains zero-event days", () => {
  const result = run({ trips: history.filter((_, i) => i % 2 === 0), vehicles: [{ ...vehicle, onboarding_date: null }] });
  assert.equal(result.coverage.exposureKnown, false);
  assert.equal(result.history.weekdays.reduce((sum, row) => sum + row.days, 0), 49);
  assert.equal(result.history.weekdays.reduce((sum, row) => sum + row.bookings, 0), 25);
  assert.equal(result.daily[0].confidence, "Limited");
});

test("same-day turnaround counts cleaning once and recognized readiness removes outstanding preparation", () => {
  const first = trip(1, "2026-12-15T12:00:00-06:00", "2026-12-16T10:00:00-06:00");
  const second = trip(2, "2026-12-16T18:00:00-06:00", "2026-12-19T13:00:00-06:00");
  const baseline = run({ trips: [first, second] });
  const selected = baseline.timeline.filter(item => item.at === local("2026-12-16T10:00").toMillis());
  assert.equal(selected.filter(item => item.activity === "Interior cleaning").length, 1);
  assert.ok(baseline.timeline.filter(item => item.phase === "departure").every(item => item.activity !== "Interior cleaning"));
  const ready = run({ trips: [{ ...second, workflow_stage: "ready_for_handoff" }], vehicles: [{ ...vehicle, needs_cleaning: false }] });
  assert.ok(ready.timeline.every(item => item.phase !== "departure" || item.activity !== "Pre-trip inspection and photography"));
  const later = run({ trips: [first, second] }, { scenario: { cleaned: ["1"] } });
  assert.equal(later.timeline.filter(item => item.at === selected[0].at && item.activity === "Interior cleaning").length, 0);
});

test("airport travel is scheduled, overlaps create conflicts, and canceled reservations are excluded", () => {
  const airportTrip = { ...future, pickup_location: "Austin Airport", return_location: "AUS", extended: true };
  const second = { ...airportTrip, id: 2, vehicle_id: "2", vehicle_name: "Juniper" };
  const canceled = { ...airportTrip, id: 3, status: "canceled" };
  const result = run({ trips: [airportTrip, second, canceled], vehicles: [vehicle, { ...vehicle, id: "2", name: "Juniper" }] });
  assert.equal(result.timeline.filter(item => item.activity === "Airport delivery travel").length, 2);
  assert.equal(result.timeline.filter(item => item.activity === "Airport retrieval travel").length, 2);
  assert.ok(result.timeline.some(item => item.activity === "Airport delivery travel" && item.conflict));
  assert.equal(result.daily[0].departures, 2);
});

test("Central calendar accounts for DST and allocates flexible work in overnight windows", () => {
  for (const [date, length] of [["2026-03-08", 23], ["2026-11-01", 25]]) {
    const start = local(`${date}T00:00`).toMillis();
    assert.equal((bounds(start, "today") - start) / 3600000, length);
  }
  const start = local("2026-12-16T23:30").toMillis();
  const result = run({ now: start, config: { ...config, weekdays: Array(7).fill({
    capacity: 3, windows: [["22:00", "02:00"]], unavailable: [],
  }) }, trips: [trip(2, "2026-12-17T01:30:00-06:00", "2026-12-18T01:00:00-06:00")] });
  assert.ok(result.timeline.filter(item => item.phase === "departure").every(item => item.assigned != null));
});

test("scenario config is isolated and percentile calculation uses complete outcomes", () => {
  const serialized = JSON.stringify(config);
  const base = run({ trips: history });
  const scenario = run({ trips: history }, { scenario: { snoozed: ["1"] } });
  assert.equal(scenario.executive.departureVolume, 0);
  assert.deepEqual(run({ trips: history }), base);
  assert.equal(JSON.stringify(config), serialized);
  assert.equal(quantile([0, 0, 10, 10, 100], 0.9), 100);
  assert.throws(() => normalizeConfig({ iterations: 5001 }), { statusCode: 400 });
  return assert.rejects(compareScenario(null, { scenario: { cleaned: "1" } }), { statusCode: 400 });
});

test("AI provider failure leaves the stored statistical forecast untouched", async () => {
  const forecast = run();
  const original = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fixture-key";
  const calls = [];
  const db = { query: async (sql) => {
    calls.push(sql);
    return { rows: sql.includes("SELECT forecast, briefing") ? [{ forecast }] : [] };
  } };
  try {
    await assert.rejects(briefing(db, "1", { fetchImpl: async () => { throw new Error("offline"); } }), { statusCode: 502 });
    assert.equal(calls.some(sql => sql.includes("SET briefing")), false);
  } finally {
    if (original === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = original;
  }
});
