const { getEnabledLocations } = require("../locations/locationSettings");

const BASE = "https://api.weather.gov";
const REFRESH_MS = 10 * 60000;
const MAX_AGE_MS = 90 * 60000;
const FALLBACK_STATION = { id: "KAUS", name: "Austin-Bergstrom" };

function readObservation(properties, station, now) {
  const value = properties?.temperature?.value;
  const unit = properties?.temperature?.unitCode;
  const observed = Date.parse(properties?.timestamp);
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isFinite(observed) ||
      observed > now + 5 * 60000) return null;
  const temperatureF = unit?.endsWith(":degC") ? value * 9 / 5 + 32 : unit?.endsWith(":degF") ? value : null;
  if (temperatureF == null) return null;
  return { temperatureF: Math.round(temperatureF * 10) / 10, observedAt: new Date(observed).toISOString(),
    stationId: station.id, stationName: station.name, source: "National Weather Service" };
}

function createLocalTemperatureService({ getLocations = getEnabledLocations, fetchImpl = fetch, clock = Date.now } = {}) {
  let reading = null;
  let nextRefresh = 0;
  let stationCache;
  let pending;

  async function getJson(path) {
    const url = new URL(path, BASE);
    if (url.origin !== BASE) throw new Error("Invalid weather station URL");
    const response = await fetchImpl(url, {
      headers: { Accept: "application/geo+json", "User-Agent": "Denmark fleet operations (https://freshcoastgarage.com)" },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Weather service HTTP ${response.status}`);
    return response.json();
  }

  async function stations() {
    if (stationCache && stationCache.expiresAt > clock()) return stationCache.stations;
    let candidates = [];
    try {
      const locations = await getLocations();
      const home = locations.find(location => /garlic creek|\bhome\b|\bbuda\b/i.test(location.label || location.id || ""));
      if (home) {
        // Weather needs the local area. Use rounded coordinates for station lookup.
        const lat = Number(home.latitude).toFixed(1);
        const lon = Number(home.longitude).toFixed(1);
        const point = await getJson(`/points/${lat},${lon}`);
        if (point.properties?.observationStations) {
          const list = await getJson(point.properties.observationStations);
          candidates = (list.features || []).map(({ properties }) => ({
            id: properties?.stationIdentifier, name: properties?.name,
          })).filter(station => typeof station.id === "string" && /^[A-Z0-9]{2,10}$/.test(station.id)).slice(0, 3);
        }
      }
    } catch {
      // The nearby airport is the fallback when station discovery fails.
    }
    if (!candidates.some(station => station.id === FALLBACK_STATION.id)) candidates.push(FALLBACK_STATION);
    stationCache = { stations: candidates, expiresAt: clock() + 6 * 60 * 60000 };
    return candidates;
  }

  async function refresh() {
    let newest = reading;
    for (const station of await stations()) {
      try {
        const result = await getJson(`/stations/${station.id}/observations/latest`);
        const observation = readObservation(result.properties, station, clock());
        if (!observation) continue;
        if (!newest || Date.parse(observation.observedAt) >= Date.parse(newest.observedAt)) newest = observation;
        if (clock() - Date.parse(observation.observedAt) <= MAX_AGE_MS) {
          // Respect station order when returning a current local observation.
          reading = observation;
          nextRefresh = clock() + REFRESH_MS;
          return;
        }
      } catch {
        // Try the next nearby station before falling back to a cached reading.
      }
    }
    reading = newest;
    nextRefresh = clock() + 60000;
  }

  return async function getLocalTemperature() {
    if (clock() >= nextRefresh) {
      if (!pending) pending = refresh().finally(() => { pending = null; });
      await pending;
    }
    return reading ? { available: true, ...reading, stale: clock() - Date.parse(reading.observedAt) > MAX_AGE_MS }
      : { available: false, source: "National Weather Service" };
  };
}

module.exports = { createLocalTemperatureService, getLocalTemperature: createLocalTemperatureService() };
