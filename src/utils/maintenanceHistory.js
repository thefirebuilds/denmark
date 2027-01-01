const centralClock = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function centralInspectionTime(value = new Date()) {
  const parts = Object.fromEntries(centralClock.formatToParts(value).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function formatInspectionTime(value, timeRecorded = false) {
  if (!value) return "Unknown date";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Unknown date";
  // The old date input produced exactly 00:00 UTC. Keep the original calendar day.
  const dateOnly = !timeRecorded && date.toISOString().endsWith("T00:00:00.000Z");
  return date.toLocaleString("en-US", {
    timeZone: dateOnly ? "UTC" : "America/Chicago", year: "numeric", month: "short", day: "numeric",
    ...(!dateOnly && { hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
  });
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value;
}

export function getUniqueMaintenanceHistory(entries) {
  const seen = new Set();
  return [...entries].sort((a, b) =>
    new Date(b?.performedAt || b?.performed_at || b?.recorded_at || 0).getTime() -
    new Date(a?.performedAt || a?.performed_at || a?.recorded_at || 0).getTime()
  ).filter(entry => {
    const date = entry.performedAt || entry.performed_at || entry.recorded_at || "";
    const parsed = date ? new Date(date) : null;
    const key = JSON.stringify([
      parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : date,
      entry.odometerMiles ?? entry.odometer_miles ?? null,
      String(entry.result || "").trim().toLowerCase(),
      String(entry.notes || "").trim().replace(/\s+/g, " ").toLowerCase(),
      stableValue(entry.data || {}),
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function groupMaintenanceHistory({ taskHistory = [], serviceHistory = [] } = {}) {
  const groups = new Map();
  function add(key, title, entry) {
    if (!groups.has(key)) groups.set(key, { key, title, entries: [] });
    groups.get(key).entries.push(entry);
  }

  for (const service of serviceHistory) {
    const title = service.title?.trim() || "Maintenance service";
    add(service.type || title.toLowerCase(), service.groupTitle || title, {
      key: `service:${service.id}`, title, date: service.performedAt, service,
    });
  }
  for (const task of taskHistory) {
    const type = task.task_type || "custom";
    const title = task.title?.trim() || "Maintenance task";
    const key = ["manual", "manual_todo", "custom", "todo"].includes(type)
      ? `${type}:${title.toLowerCase()}` : type;
    add(key, title, { key: `task:${task.id}`, title, date: task.updated_at || task.updatedAt, task });
  }

  return [...groups.values()].map(group => {
    const services = group.entries.filter(row => row.service).map(row => row.service);
    const visible = new Set(getUniqueMaintenanceHistory(services));
    const entries = group.entries.filter(row => !row.service || visible.has(row.service))
      .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)).slice(0, 10);
    return { ...group, entries };
  });
}
