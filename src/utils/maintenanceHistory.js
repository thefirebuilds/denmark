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
      parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : date,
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

  return [...groups.values()].map((group) => ({
    ...group,
    entries: group.entries.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0)).slice(0, 10),
  }));
}
