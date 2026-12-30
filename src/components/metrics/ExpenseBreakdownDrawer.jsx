import { useEffect, useMemo, useState } from "react";
import { analyzeExpenses } from "../../utils/expenseAnalysis";

const palette = ["#62c5ff", "#49d7ad", "#ffc56d", "#b9a2ff", "#fb8e96", "#6cd9e8", "#8595ad"];
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = cents => usd.format(cents / 100);
const signed = cents => (cents > 0 ? "+" : "") + money(cents);
const share = value => value > 0 && value < 0.001 ? "<0.1%" : `${(value * 100).toFixed(1)}%`;
const date = value => new Date(value + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const endpoint = (import.meta.env.VITE_API_BASE_URL || "") + "/api/metrics/expenses/detail";

function SpendingChart({ field, groups, selected, onSelect }) {
  const [expanded, setExpanded] = useState(false);
  const leading = groups.slice(0, 6);
  const rest = groups.slice(6);
  const other = rest.reduce((sum, group) => sum + group.share, 0);
  let offset = 0;
  const stops = [...leading.map(group => group.share), other].map((portion, index) => {
    const start = offset;
    offset += portion * 100;
    return `${palette[index]} ${start}% ${offset}%`;
  });
  const largest = groups[0];
  return (
    <section className="spend-chart">
      <h3>By {field}</h3>
      {largest?.share > 0 ? (
        <div className="spend-chart-head">
          <div className="spend-ring" aria-hidden="true" style={{ background: `conic-gradient(${stops.join(", ")})` }}>
            <strong>{share(largest.share)}</strong>
          </div>
          <div><small>Largest {field}</small><strong>{largest.name}</strong>
            <div>{money(largest.amount)} · {largest.count} {largest.count === 1 ? "entry" : "entries"}</div>
          </div>
        </div>
      ) : <p>No positive spending in this selection.</p>}
      {(expanded || rest.some(row => row.key === selected) ? groups : leading).map((row, index) => (
        <button type="button" className="spend-row" key={row.key} aria-pressed={selected === row.key}
          onClick={() => onSelect(field, row.key)}>
          <i style={{ background: palette[Math.min(index, 6)] }} />
          <span>{row.name}<small>{row.count} {row.count === 1 ? "entry" : "entries"} · {share(row.share)}</small></span>
          <span>{money(row.amount)}{row.change != null && <small className={row.change > 0 ? "spend-up" : row.change < 0 ? "spend-down" : ""}>{signed(row.change)}</small>}</span>
        </button>
      ))}
      {rest.length > 0 && !rest.some(row => row.key === selected) && (
        <button type="button" className="metrics-inline-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show top six" : `Other (${rest.length}) · ${share(other)} · Show all`}
        </button>
      )}
    </section>
  );
}

export default function ExpenseBreakdownDrawer({ range, revision, onClose, children }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [filters, setFilters] = useState({});
  const [limit, setLimit] = useState(25);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previousOverflow; };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setData(null);
    setError("");
    fetch(`${endpoint}?${new URLSearchParams({ range })}`, { signal: controller.signal })
      .then(async response => {
        const result = await response.json();
        if (!response.ok || !Array.isArray(result.items)) throw new Error(result.error || "Unable to load expenses.");
        if (!controller.signal.aborted) setData(result);
      })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [range, revision, retry]);

  const report = useMemo(() => data && analyzeExpenses(data.items, data.previous, filters), [data, filters]);
  const increases = report && ["category", "vendor"].map(field =>
    report[field].reduce((best, row) => row.change > 0 && row.change > (best?.change ?? 0) ? row : best, null));
  const select = (field, key) => {
    setFilters(current => ({ ...current, [field]: current[field] === key ? null : key }));
    setLimit(25);
  };
  return <>
    <div className="drawer-backdrop" onClick={onClose} />
    <aside className="app-drawer app-drawer--right metrics-expense-drawer" aria-label="Expense breakdown">
      <div className="app-drawer-header">
        <div>
          <div className="app-drawer-title">Expense Breakdown</div>
          <div className="app-drawer-subtitle">{data && `${data.startDate ? date(data.startDate) + " – " : "All expenses through "}${date(data.endDate)}`}</div>
        </div>
        <button type="button" className="app-drawer-close" aria-label="Close expense breakdown" onClick={onClose}>×</button>
      </div>
      <div className="app-drawer-body metrics-financial-drawer-body">
        {error ? <p role="alert">{error} <button className="metrics-inline-button" onClick={() => setRetry(retry + 1)}>Retry</button></p>
          : !data ? <p role="status">Loading expenses…</p>
          : !data.items.length ? <p>No expenses were recorded for this range.</p>
          : <>
            <div className="spend-overview">
              <div><small>{filters.category || filters.vendor ? "Selected expenses" : "Total expenses"}</small>
                <strong>{money(report.amount)}</strong> · {report.items.length} entries</div>
              {report.change != null && <div><small>vs. {date(data.previousStart)} – {date(data.previousEnd)}</small>
                <strong className={report.change > 0 ? "spend-up" : "spend-down"}>{signed(report.change)}</strong></div>}
            </div>
            {increases.some(Boolean) && !filters.category && !filters.vendor && (
              <div className="spend-insights">
                <strong>Largest increases</strong>
                {increases.map((row, i) => row && <button key={i} type="button" className="metrics-inline-button"
                  onClick={() => select(i ? "vendor" : "category", row.key)}>
                  {i ? "Vendor" : "Category"} · {row.name} {signed(row.change)}
                </button>)}
              </div>
            )}
            <div className="spend-filter">
              {["category", "vendor"].map(field => filters[field] && (
                <button className="metrics-inline-button" type="button" key={field} onClick={() => select(field, filters[field])}>
                  {field} · {report[field].find(row => row.key === filters[field])?.name || filters[field]} ×
                </button>
              ))}
              {(filters.category || filters.vendor) && <button className="metrics-inline-button" type="button" onClick={() => setFilters({})}>Clear filters</button>}
            </div>
            <div className="spend-charts">
              {["category", "vendor"].map(field => <SpendingChart key={field} field={field} groups={report[field]} selected={filters[field]} onSelect={select} />)}
            </div>
            <small className="spend-help">Select a row to filter the other chart and purchases. {data.previous && "Changes compare net spending with the preceding period. "}Shares use positive group totals only.</small>
            <section className="metrics-financial-section">
              <div className="metrics-financial-section-title">Purchases · highest cost first ({report.items.length})</div>
              {report.items.length ? children(report.items.slice(0, limit)) : <p>No entries match these filters.</p>}
              {report.items.length > limit && <button type="button" className="metrics-inline-button" onClick={() => setLimit(limit + 25)}>Show more purchases</button>}
            </section>
          </>}
      </div>
    </aside>
  </>;
}
