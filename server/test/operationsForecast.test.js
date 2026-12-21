const assert = require("node:assert/strict");
const test = require("node:test");
const { DateTime } = require("luxon");
const { runForecast, reconstructTrips, backtestForecast, defaults, quantile, bounds, normalizeConfig } = require("../services/metrics/operationsForecastEngine");
const { buildDemandSampler } = require("../services/metrics/historicalDemand");
const { briefing, compareScenario, getForecast } = require("../services/metrics/operationsForecastService");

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

test("weekday launches and returns forecast an empty schedule without booking timestamps", () => {
  const trips = Array.from({ length: 8 }, (_, index) => {
    const start = local("2026-12-12T10:00").minus({ weeks: index });
    return trip(index + 30, start.toISO(), start.plus({ days: 2 }).toISO());
  });
  const result = run({ trips });
  assert.equal(result.coverage.demandModel, "weekday_departures");
  assert.equal(result.timeline.length, 0);
  assert.equal(result.surge[0].bookings, null);
  assert.equal(result.fleet[0].booking, null);
  assert.ok(result.daily.find(day => day.weekday === 6).departures > 0);
  assert.ok(result.daily.find(day => day.weekday === 1).returns > 0);
  assert.ok(result.executive.expected > 0);
  const restricted = run({ trips, config: { ...config, listingRules: { 1: { ...rules, advanceHours: 168 } } } });
  assert.equal(restricted.executive.departureVolume, 0);
});

test("booked, snoozed and blocked vehicles receive no overlapping predictions; unverified rules permit demand forecasting", () => {
  const occupied = { ...future, trip_start: "2026-12-15T12:00:00-06:00", trip_end: "2027-01-15T12:00:00-06:00" };
  for (const changes of [
    { trips: [...history, occupied] },
    { vehicles: [{ ...vehicle, blocked: true }], trips: history },
    { config: { ...config, listingRules: { 1: { ...rules, snoozed: true } } }, trips: history },
  ]) {
    assert.equal(run(changes).executive.departureVolume, 0);
  }
  const inferred = run({ config: { ...config, listingRules: {} }, trips: history });
  assert.ok(inferred.executive.departureVolume > 0);
  assert.equal(inferred.coverage.inferredRules, 1);
  assert.equal(inferred.daily[0].confidence, "Limited");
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

test("monthly and weekday history influence demand, including zero-event days", () => {
  const dates = Array.from({ length: 730 }, (_, index) => local("2024-01-01").plus({ days: index }));
  const days = dates.map(date => ({ start: date.toMillis(), weekday: date.weekday, exposure: 5,
    launches: Array.from({ length: (date.month === 7 ? 3 : 0) + (date.weekday === 6 ? 2 : 0) }) }));
  const sampler = buildDemandSampler(days, { observations: day => day.launches, exposure: day => day.exposure });
  const rate = date => sampler.forDay({ start: local(date).toMillis(), weekday: local(date).weekday }).rate;
  assert.ok(rate("2026-07-04") > rate("2026-02-07"));
  assert.ok(rate("2026-07-11") > rate("2026-07-13"));
  assert.ok(sampler.scores.month.days > 0);
});

test("secured departures reduce residual demand, capacity warnings include predicted work", () => {
  const lowCapacity = { ...config, weekdays: Array(7).fill({ ...wide, capacity: 0.25 }), listingRules: {} };
  const idle = run({ trips: history, config: lowCapacity });
  const reserved = run({ trips: [...history, future], config: lowCapacity });
  assert.ok(idle.daily[0].additionalDepartures > reserved.daily[0].additionalDepartures);
  assert.ok(idle.daily[0].over > 0.5);
  assert.ok(idle.daily[0].percentiles[90] > idle.daily[0].capacity);
  assert.ok(idle.daily[0].unconstrainedDepartures >= idle.daily[0].additionalDepartures);
  assert.equal(run({ trips: history }, { horizon: "90d" }).daily.length, 90);
});

test("booking lead-time lookahead forecasts arrivals that launch beyond the selected horizon", () => {
  const trips = history.map(row => ({ ...row, booked_at: local(row.trip_start).minus({ hours: 240 }).toISO() }));
  const result = run({ trips }, { horizon: "7d" });
  assert.equal(result.coverage.bookingLookaheadDays, 10);
  assert.ok(result.daily.some(day => day.additionalBookings > 0));
  assert.ok(result.daily.every(day => day.additionalDepartures === 0));
});

test("days fully occupied by existing rentals are censored from demand fitting", () => {
  const trips = Array.from({ length: 7 }, (_, index) => {
    const start = local("2026-12-07T10:00").minus({ weeks: index });
    return trip(index + 100, start.toISO(), start.plus({ days: 5 }).toISO());
  });
  const result = run({ trips });
  assert.ok(result.coverage.censoredHistoryDays > 0);
  assert.ok(result.coverage.predictionAvailable);
});

test("as-of reconstruction excludes later bookings and uses only revisions known at the cutoff", () => {
  const booked = { ...future, booked_at: local("2026-12-01").toISO(), original_start: future.trip_start,
    original_end: future.trip_end, trip_end: local("2026-12-30").toISO(), booking_versions: [
      { at: local("2026-12-02").toISO(), start: future.trip_start, end: local("2026-12-18").toISO() },
      { at: local("2026-12-20").toISO(), start: future.trip_start, end: local("2026-12-30").toISO() },
    ] };
  const rows = reconstructTrips([booked, { ...booked, id: 2, booked_at: local("2026-12-17").toISO() }], now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trip_end, local("2026-12-18").toISO());
  assert.equal(rows[0].closed_out, false);
  const laterCancellation = { ...booked, status: "canceled", canceled_at: local("2026-12-17").toISO() };
  assert.equal(reconstructTrips([laterCancellation], now).length, 1);
  assert.equal(reconstructTrips([laterCancellation], local("2026-12-18").toMillis()).length, 0);
  assert.equal(reconstructTrips([{ ...laterCancellation, canceled_at: null }], now)[0].status, null);
  const empty = backtestForecast({ now, config, vehicles: [vehicle], trips: [], actuals: [] });
  assert.equal(empty.origins, 0);
  assert.ok(empty.rows.every(row => row.departureError === null));
});

test("historical backtesting reports all five lead times and compares against committed workload", () => {
  const trips = Array.from({ length: 75 }, (_, index) => {
    const start = local("2026-12-15T14:00").minus({ days: index });
    const end = start.plus({ hours: 18 });
    return trip(index + 100, start.toISO(), end.toISO(), { booked_at: start.minus({ hours: 2 }).toISO(),
      original_start: start.toISO(), original_end: end.toISO() });
  });
  const result = backtestForecast({ now, config, vehicles: [vehicle], trips, actuals: [] });
  assert.ok(result.origins > 0);
  assert.deepEqual(result.rows.map(row => row.lead), [1, 3, 7, 14, 30]);
  assert.ok(result.rows.every(row => row.count > 0 && Number.isFinite(row.laborError) && row.p90Coverage >= 0 && row.p90Coverage <= 1));
  assert.ok(result.rows.every(row => row.departureError < row.committedError));
  assert.ok(result.rows.every(row => row.measuredDays === 0 && row.measuredError === null));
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

test("a late ABIA pickup puts round-trip drive time on the pickup day", () => {
  const pickup = trip(9, local("2026-12-16T23:00").toISO(), local("2026-12-20T11:00").toISO(),
    { pickup_location: "ABIA" });
  const result = run({ now: local("2026-12-16T19:00").toMillis(), trips: [pickup],
    config: { ...config, weekdays: defaults.weekdays } }, { horizon: "today" });
  const delivery = result.timeline.find(item => item.activity === "Airport delivery travel");
  assert.equal(delivery.minutes, 75);
  assert.equal(delivery.earliest, local("2026-12-16T21:45").toMillis());
  assert.equal(delivery.deadline, local("2026-12-16T23:00").toMillis());
  assert.equal(delivery.conflict, true);
  assert.equal(result.daily[0].travel, 1.25);
});

test("idle inventory counts vehicles awaiting tolls independently of prediction eligibility", () => {
  const returned = trip(9, local("2026-12-15T10:00").toISO(), local("2026-12-16T12:00").toISO(),
    { workflow_stage: "awaiting_expenses" });
  const result = run({ trips: [returned, { ...future, id: 2, vehicle_id: "3" }],
    config: { ...config, listingRules: {} },
    vehicles: [vehicle, { ...vehicle, id: "2", blocked: true }, { ...vehicle, id: "3" }, { ...vehicle, id: "4", eligible: false }] });
  assert.equal(result.executive.idle, 2);
  assert.equal(result.coverage.predictionIdle, 2);
  assert.equal(result.daily[0].departures, 1);
  assert.equal(result.daily[0].returns, 0);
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

test("a forecast worker saves a version and reuses it while its inputs are current", async () => {
  let saved;
  let inserts = 0;
  const db = { query: async (sql, args) => {
    if (sql.includes("CREATE TABLE")) return { rows: [] };
    if (sql.includes("AS trip_count")) {
      assert.fail("The version query should use forecast-related inputs");
    }
    if (sql.includes("AS tasks") && sql.includes("md5(")) return { rows: [{ trips: 'unchanged' }] };
    if (sql.includes("FROM operations_forecast_snapshots")) return { rows: saved ? [saved] : [] };
    if (sql.includes("INSERT INTO operations_forecast_snapshots")) {
      inserts++;
      saved = { id: "1", source_version: args[2], calculated_at: args[3], forecast: JSON.parse(args[4]) };
      return { rows: [{ id: saved.id }] };
    }
    if (sql.includes("SELECT value FROM app_settings")) return { rows: [{ value: config }] };
    if (sql.includes("FROM vehicles v")) return { rows: [vehicle] };
    if (sql.includes("FROM trips t") || sql.includes("FROM operations_labor_entries")) return { rows: [] };
    assert.fail(`Unexpected query: ${sql}`);
  } };
  const first = await getForecast(db, { horizon: "14d", period: "90" });
  assert.equal(first.forecast.daily.length, 14);
  assert.equal(first.forecast.executive.idle, 1);
  const second = await getForecast(db, { horizon: "14d", period: "90" });
  assert.equal(second.id, first.id);
  assert.equal(inserts, 1);
});
