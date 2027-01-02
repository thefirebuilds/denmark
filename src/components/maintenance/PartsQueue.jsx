import { useEffect, useState } from "react";
import { MAINTENANCE_TASKS_UPDATED_EVENT, notifyMaintenanceTasksUpdated } from "../../utils/maintenanceEvents";
import "../../styles/parts-queue.css";

const endpoint = (import.meta.env.VITE_API_BASE_URL || "") + "/api/maintenance-tasks";

export default function PartsQueue({ onOpenMaintenanceVehicle }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active;
    function load() {
      active?.abort();
      const controller = new AbortController();
      active = controller;
      fetch(endpoint + "/parts", { signal: controller.signal, cache: "no-store" })
        .then(async response => {
          if (response.status === 403 || response.status === 401) return null;
          if (!response.ok) throw Error();
          const data = await response.json();
          if (!Array.isArray(data.items)) throw Error();
          return data.items;
        })
        .then(rows => {
          if (!controller.signal.aborted) {
            setItems(rows);
            setError("");
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setError("Could not refresh the parts list.");
        });
    }
    load();
    window.addEventListener(MAINTENANCE_TASKS_UPDATED_EVENT, load);
    window.addEventListener("focus", load);
    return () => {
      active?.abort();
      window.removeEventListener(MAINTENANCE_TASKS_UPDATED_EVENT, load);
      window.removeEventListener("focus", load);
    };
  }, [revision]);

  async function markOrdered(item) {
    setSaving(item.id);
    setError("");
    try {
      const response = await fetch(endpoint + "/" + encodeURIComponent(item.id), {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ needsParts: false }),
      });
      if (!response.ok) throw Error();
      const { task } = await response.json();
      if (String(task?.id) !== String(item.id) || task.trigger_context?.needsParts !== false) throw Error();
      setItems(rows => rows?.filter(row => row.id !== item.id) ?? null);
      notifyMaintenanceTasksUpdated({ task, taskId: Number(item.id), source: "parts_ordered" });
    } catch {
      setError("Could not mark this part ordered. The to-do is still on the list.");
    } finally {
      setSaving(null);
    }
  }

  if (!items && !error) return null;
  const count = items?.length ?? 0;
  const vehicleCount = new Set(items?.map(item => item.vehicle_key)).size;
  return (
    <details className="parts-queue">
      <summary>Parts to order <strong>{items ? count : "Unavailable"}</strong>
        {count > 0 && <span>{vehicleCount} {vehicleCount === 1 ? "vehicle" : "vehicles"}</span>}
      </summary>
      {error && <p role="alert">{error} <button type="button" onClick={() => setRevision(n => n + 1)}>Retry</button></p>}
      {!error && count === 0 && <p>Check "Need to order parts" on a maintenance to-do to add it here.</p>}
      {count > 0 && <>
        <p>Marking a part ordered removes it here and keeps the repair open.</p>
        <ul>
          {items.map(item => (
            <li key={item.id}>
              <div>
                <button className="parts-vehicle" type="button" onClick={() => onOpenMaintenanceVehicle?.(item.vehicle_key)}>{item.vehicle}</button>
                <small>{item.priority} priority</small>
                <div>{item.title}</div>
                {item.description && <small>{item.description}</small>}
              </div>
              <button type="button" disabled={saving !== null} onClick={() => markOrdered(item)}
                aria-label={`Mark ${item.title} for ${item.vehicle} ordered`}>
                {saving === item.id ? "Saving..." : "Mark ordered"}
              </button>
            </li>
          ))}
        </ul>
      </>}
    </details>
  );
}
