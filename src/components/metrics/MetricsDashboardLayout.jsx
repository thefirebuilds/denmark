import { Children, cloneElement, useState } from "react";

const STORAGE_KEY = "denmark.metrics.layout";

function readOrder(defaultOrder) {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (Array.isArray(stored)) {
      return [...new Set([...stored.filter(id => defaultOrder.includes(id)), ...defaultOrder])];
    }
  } catch {
    // The dashboard can still use the default order without storage.
  }
  return defaultOrder;
}

export function MetricsLayoutCard({ children, label, compact, controls }) {
  return (
    <div
      className={`metrics-layout__card${compact ? " metrics-layout__card--compact" : ""}${controls?.target ? " metrics-layout__card--target" : ""}`}
      onDragOver={controls?.onDragOver}
      onDragLeave={controls?.onDragLeave}
      onDrop={controls?.onDrop}
    >
      {controls && (
        <div className="metrics-layout__handle">
          <span className="metrics-layout__grip" draggable onDragStart={controls.onDragStart} onDragEnd={controls.onDragEnd}>
            <span aria-hidden="true">⠿</span> {label}
          </span>
          <button type="button" className="metrics-inline-button" aria-label={`Move ${label} up`}
            disabled={!controls.previous} onClick={controls.previous}>↑</button>
          <button type="button" className="metrics-inline-button" aria-label={`Move ${label} down`}
            disabled={!controls.next} onClick={controls.next}>↓</button>
        </div>
      )}
      {children}
    </div>
  );
}

export default function MetricsDashboardLayout({ children }) {
  const sections = Children.toArray(children);
  const cards = sections.filter(section => section.props?.layoutId);
  const fixed = sections.filter(section => !section.props?.layoutId);
  const defaultOrder = cards.map(card => card.props.layoutId);
  const [saved, setSaved] = useState(() => readOrder(defaultOrder));
  const [draft, setDraft] = useState(null);
  const [dragging, setDragging] = useState(null);
  const [target, setTarget] = useState(null);
  const [error, setError] = useState("");
  const ordered = draft || saved;
  const visible = ordered.filter(id => cards.some(card => card.props.layoutId === id && card.props.visible !== false));

  function move(id, destination) {
    setDraft(order => {
      if (!order || id === destination || !order.includes(id) || !order.includes(destination)) return order;
      const next = order.filter(item => item !== id);
      next.splice(order.indexOf(destination), 0, id);
      return next;
    });
  }

  function endDrag() {
    setDragging(null);
    setTarget(null);
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(draft));
      setSaved(draft);
      setDraft(null);
      setError("");
      endDrag();
    } catch {
      setError("This browser could not save your layout.");
    }
  }

  return <>
    <div className="metrics-layout__toolbar">
      {draft ? <>
        <span>Drag the handles or use the arrow buttons to move cards.</span>
        <button type="button" className="metrics-inline-button" onClick={() => setDraft(defaultOrder)}>Reset order</button>
        <button type="button" className="metrics-inline-button" onClick={() => {
          setDraft(null);
          setError("");
          endDrag();
        }}>Cancel</button>
        <button type="button" className="metrics-topbar__button" onClick={save}>Save layout</button>
      </> : <button type="button" className="metrics-topbar__button" onClick={() => setDraft(saved)}>Edit layout</button>}
      {error && <span role="alert">{error}</span>}
    </div>
    <div className="metrics-layout">
      {visible.map((id, index) => {
        const card = cards.find(section => section.props.layoutId === id);
        return cloneElement(card, {
          controls: draft ? {
            target: target === id,
            previous: index > 0 ? () => move(id, visible[index - 1]) : null,
            next: index < visible.length - 1 ? () => move(id, visible[index + 1]) : null,
            onDragStart(event) {
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", id);
              setDragging(id);
            },
            onDragEnd: endDrag,
            onDragOver(event) {
              if (!dragging || dragging === id) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setTarget(id);
            },
            onDragLeave(event) {
              if (!event.currentTarget.contains(event.relatedTarget)) setTarget(current => current === id ? null : current);
            },
            onDrop(event) {
              if (!dragging) return;
              event.preventDefault();
              move(dragging, id);
              endDrag();
            },
          } : null,
        });
      })}
    </div>
    {fixed}
  </>;
}
