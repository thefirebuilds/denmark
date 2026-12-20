const assert = require("node:assert/strict");
const test = require("node:test");
const { createLocalTemperatureService } = require("../services/weather/localTemperature");

const observed = "2026-12-20T17:50:00Z";
const start = Date.parse("2026-12-20T18:00:00Z");
const json = properties => ({ ok: true, json: async () => ({ properties }) });

test("local temperature uses a nearby NWS station and coalesces simultaneous reads", async () => {
  const calls = [];
  const service = createLocalTemperatureService({
    clock: () => start,
    getLocations: async () => [{ label: "Garlic Creek", latitude: 30.0876, longitude: -97.8412 }],
    fetchImpl: async (url) => {
      calls.push(url.pathname);
      if (url.pathname.startsWith("/points/")) {
        assert.equal(url.pathname, "/points/30.1,-97.8");
        return json({ observationStations: "https://api.weather.gov/gridpoints/EWX/20,20/stations" });
      }
      if (url.pathname.endsWith("/stations")) return {
        ok: true, json: async () => ({ features: [{ properties: { stationIdentifier: "KTEST", name: "Test station" } }] }),
      };
      return json({ timestamp: observed, temperature: { value: 20, unitCode: "wmoUnit:degC" } });
    },
  });
  const [topBanner, inspection] = await Promise.all([service(), service()]);
  assert.deepEqual(topBanner, inspection);
  assert.equal(topBanner.temperatureF, 68);
  assert.equal(topBanner.stationId, "KTEST");
  assert.equal(topBanner.stale, false);
  assert.equal(topBanner.observedAt, new Date(observed).toISOString());
  await service();
  assert.equal(calls.length, 3);
});

test("a provider outage preserves the last actual temperature with a stale indicator", async () => {
  let now = start;
  let offline = false;
  const service = createLocalTemperatureService({
    clock: () => now, getLocations: async () => [],
    fetchImpl: async url => {
      assert.equal(url.pathname, "/stations/KAUS/observations/latest");
      if (offline) throw new Error("offline");
      return json({ timestamp: observed, temperature: { value: 68, unitCode: "wmoUnit:degF" } });
    },
  });
  assert.equal((await service()).temperatureF, 68);
  offline = true;
  now += 100 * 60000;
  const stale = await service();
  assert.equal(stale.temperatureF, 68);
  assert.equal(stale.stale, true);
  assert.equal(stale.observedAt, new Date(observed).toISOString());
});

test("missing observations never become a fictitious zero-degree reading", async () => {
  const service = createLocalTemperatureService({
    clock: () => start, getLocations: async () => [],
    fetchImpl: async () => json({ timestamp: observed, temperature: { value: null, unitCode: "wmoUnit:degC" } }),
  });
  assert.equal((await service()).available, false);
});
