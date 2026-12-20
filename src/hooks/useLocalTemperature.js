import { useEffect, useState } from "react";

const API_BASE = import.meta.env.VITE_API_BASE_URL || "";
const REFRESH_MS = 10 * 60000;
let cached = null;
let expiresAt = 0;
let pending;

function loadTemperature() {
  if (cached && Date.now() < expiresAt) return Promise.resolve(cached);
  if (!pending) {
    pending = fetch(`${API_BASE}/api/local-temperature`).then(async response => {
      if (!response.ok) throw new Error("Temperature unavailable");
      cached = await response.json();
      expiresAt = Date.now() + (cached.available ? REFRESH_MS : 60000);
      return cached;
    }).catch(() => {
      expiresAt = Date.now() + 60000;
      return cached || { available: false };
    }).finally(() => { pending = null; });
  }
  return pending;
}

export function useLocalTemperature(enabled = true) {
  const [reading, setReading] = useState(cached);
  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    const refresh = () => loadTemperature().then(result => {
      if (active) setReading({ ...result });
    });
    void refresh();
    const timer = setInterval(refresh, 60000);
    return () => { active = false; clearInterval(timer); };
  }, [enabled]);
  return reading && {
    ...reading,
    stale: reading.stale || (reading.available && Date.now() - Date.parse(reading.observedAt) > 90 * 60000),
  };
}

export function temperatureObservationTime(value) {
  return value ? new Date(value).toLocaleString("en-US", {
    timeZone: "America/Chicago", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }) : "";
}

export function centralDate(value = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
}
