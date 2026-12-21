import { useEffect, useRef, useState } from "react";
import "../../styles/operations-forecast.css";

const endpoint = `${import.meta.env.VITE_API_BASE_URL || ""}/api/metrics/operations-forecast`;
const weekdayNames = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const horizons = [["today", "Today"], ["48h", "Next 48 hours"], ["7d", "Next 7 days"], ["14d", "Next 14 days"], ["30d", "Next 30 days"], ["60d", "Next 60 days"], ["90d", "Next 90 days"]];
const historyPeriods = [["30", "30 days"], ["90", "90 days"], ["180", "180 days"], ["365", "365 days"], ["all", "All available history"]];
const number = value => value == null ? "—" : Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
const hours = value => value == null ? "—" : `${number(value)} h`;
const percent = value => value == null ? "—" : `${Math.round(value * 100)}%`;
const localTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", dateStyle: "medium", timeStyle: "short" });
const time = value => value == null ? "—" : localTime.format(new Date(value));
const displayDate = day => day ? new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" })
  .format(new Date(`${day}T12:00:00Z`)) : "—";
const emptyScenario = { cleaned: [], snoozed: [], capacity: "", advance: "", buffer: "", cleaning: "", travel: "", date: "", from: "", to: "" };

async function request(path = "", options = {}) {
  const response = await fetch(endpoint + path, {
    ...options,
    ...(options.body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Operations Forecast is temporarily unavailable.");
  return data;
}

function Table({ headings, rows, caption }) {
  return <div className="operations-table"><table>
    {caption && <caption>{caption}</caption>}
    <thead><tr>{headings.map(head => <th key={head} scope="col">{head}</th>)}</tr></thead>
    <tbody>{rows.map(({ key, cells }) => <tr key={key}>
      {cells.map((cell, i) => i === 0 ? <th key={headings[i]} scope="row">{cell}</th> : <td key={headings[i]}>{cell}</td>)}
    </tr>)}</tbody>
  </table></div>;
}

function WorkloadChart({ days, selectDay }) {
  const scale = Math.max(1, ...days.flatMap(day => [day.expected, day.percentiles[90], day.capacity]));
  return <div className="operations-chart" aria-label="Daily workload forecast">
    <div className="operations-legend">
      <span className="operations-key-confirmed">Scheduled</span><span className="operations-key-conditional">Conditional</span>
      <span className="operations-key-extra">Predicted</span><span className="operations-key-p90">P90</span><span className="operations-key-capacity">Capacity</span>
    </div>
    {days.map(day => {
      const scheduled = day.expectedScheduled ?? day.confirmed, conditional = day.expectedConditional ?? day.conditional, additional = day.additional;
      const width = value => `${value / scale * 100}%`;
      return <button type="button" className="operations-chart-row" key={day.date} onClick={() => selectDay(day.date)}
        aria-label={`${displayDate(day.date)}, expected ${hours(day.expected)}, P90 ${hours(day.percentiles[90])}, capacity ${hours(day.capacity)}`}>
        <span>{displayDate(day.date)}</span>
        <span className="operations-bar">
          <i className="operations-key-confirmed" style={{ width: width(scheduled) }} />
          <i className="operations-key-conditional" style={{ width: width(conditional) }} />
          <i className="operations-key-extra" style={{ width: width(additional) }} />
          <i className="operations-mark operations-key-p90" style={{ left: width(day.percentiles[90]) }} />
          <i className="operations-mark operations-key-capacity" style={{ left: width(day.capacity) }} />
        </span>
        <strong>{hours(day.expected)}</strong>
      </button>;
    })}
  </div>;
}

function Heatmap({ forecast }) {
  const [mode, setMode] = useState("expectedHours");
  const days = mode === "historical"
    ? forecast.history.weekdays.map(row => ({ key: row.weekday, title: weekdayNames[row.weekday - 1], values: row.hours }))
    : forecast.daily.map(day => ({ key: day.date, title: displayDate(day.date), values: day[mode] }));
  const max = Math.max(15, ...days.flatMap(day => day.values));
  return <section>
    <div className="operations-section-header"><h2>Hourly workload</h2>
      <label>View <select value={mode} onChange={event => setMode(event.target.value)}>
        <option value="expectedHours">Expected workload</option><option value="confirmedHours">Scheduled workload</option>
        <option value="highHours">High demand · hourly P90</option><option value="historical">Historical average</option>
      </select></label>
    </div>
    <div className="operations-table"><table className="operations-heatmap">
      <caption>Estimated labor minutes by local hour</caption>
      <thead><tr><th scope="col">Day</th>{Array.from({ length: 24 }, (_, hour) => <th key={hour} scope="col">{hour}</th>)}</tr></thead>
      <tbody>{days.map(day => <tr key={day.key}><th scope="row">{day.title}</th>
        {day.values.map((value, hour) => <td key={hour} style={{ "--operations-heat": value / max }}
          title={`${day.title}, ${hour}:00 · ${number(value)} min`}>{value >= 1 ? Math.round(value) : "·"}</td>)}
      </tr>)}</tbody>
    </table></div>
  </section>;
}

function ScenarioForm({ vehicles, settings, busy, run, clear }) {
  const [draft, setDraft] = useState(emptyScenario);
  const update = (key, value) => setDraft(current => ({ ...current, [key]: value }));
  const toggle = (key, id) => update(key, draft[key].includes(id) ? draft[key].filter(value => value !== id) : [...draft[key], id]);
  function submit(event) {
    event.preventDefault();
    const config = {};
    if (draft.capacity !== "") config.weekdays = settings.weekdays.map(day => ({ ...day, capacity: Number(draft.capacity) }));
    if (draft.advance !== "" || draft.buffer !== "") config.listingRules = Object.fromEntries(
      Object.entries(settings.listingRules).map(([id, rule]) => [id, { ...rule,
        ...(draft.advance !== "" ? { advanceHours: Math.max(rule.advanceHours, Number(draft.advance)) } : {}),
        ...(draft.buffer !== "" ? { bufferHours: Math.max(rule.bufferHours, Number(draft.buffer)) } : {}),
      }])
    );
    if (draft.cleaning !== "" || draft.travel !== "") {
      config.activities = { ...settings.activities };
      const assign = (keys, value) => keys.forEach(key => {
        const minutes = Number(value);
        config.activities[key] = { ...config.activities[key], minutes, min: minutes, max: minutes, manual: true };
      });
      if (draft.cleaning !== "") assign(["interior"], draft.cleaning);
      if (draft.travel !== "") {
        assign(["delivery", "retrieval"], draft.travel);
        config.travelRules = settings.travelRules.map(rule => ({ ...rule, minutes: Number(draft.travel) }));
      }
    }
    if (draft.date && draft.from && draft.to) {
      const weekday = (new Date(`${draft.date}T12:00:00Z`).getUTCDay() + 6) % 7;
      const day = settings.overrides[draft.date] || (config.weekdays || settings.weekdays)[weekday];
      config.overrides = { ...settings.overrides, [draft.date]: { ...day, unavailable: [...day.unavailable, [draft.from, draft.to]] } };
    }
    run({ cleaned: draft.cleaned, snoozed: draft.snoozed, config });
  }
  return <details className="operations-disclosure"><summary>What-if scenario</summary>
    <form className="operations-form" onSubmit={submit}>
      <div className="operations-table"><table>
        <thead><tr><th>Vehicle</th><th>Clean and ready</th><th>Snooze</th></tr></thead>
        <tbody>{vehicles.map(vehicle => <tr key={vehicle.id}>
          <th scope="row">{vehicle.name}</th>
          {["cleaned", "snoozed"].map(key => <td key={key}><input type="checkbox" checked={draft[key].includes(vehicle.id)}
            onChange={() => toggle(key, vehicle.id)} aria-label={`${vehicle.name} ${key}`} /></td>)}
        </tr>)}</tbody>
      </table></div>
      <div className="operations-fields">
        {[["capacity", "Daily capacity (hours)", 24], ["advance", "Minimum advance notice (hours)", 720],
          ["buffer", "Minimum turnaround buffer (hours)", 168], ["cleaning", "Interior cleaning (minutes)", 720],
          ["travel", "Airport round trip (minutes)", 720]].map(([key, label, max]) =>
          <label key={key}>{label}<input type="number" min="0" max={max} step="0.25" value={draft[key]} onChange={event => update(key, event.target.value)} /></label>)}
        {[["date", "Unavailable date", "date"], ["from", "Unavailable from", "time"], ["to", "Unavailable until", "time"]]
          .map(([key, label, type]) => <label key={key}>{label}<input type={type} value={draft[key]} required={Boolean(draft.date || draft.from || draft.to)}
            onChange={event => update(key, event.target.value)} /></label>)}
      </div>
      <div className="operations-controls">
        <button disabled={busy}>Run hypothetical scenario</button>
        <button type="button" onClick={() => { setDraft(emptyScenario); clear(); }}>Clear scenario</button>
      </div>
    </form>
  </details>;
}

function ForecastSettings({ metadata, save, busy }) {
  const [config, setConfig] = useState(metadata.config);
  const [advanced, setAdvanced] = useState(() => JSON.stringify({
    weekdays: metadata.config.weekdays, overrides: metadata.config.overrides,
    travelRules: metadata.config.travelRules,
  }, null, 2));
  const [error, setError] = useState("");
  function submit(event) {
    event.preventDefault();
    try {
      setError("");
      save({ ...config, ...JSON.parse(advanced) });
    } catch {
      setError("Check the formatting of the availability and travel settings.");
    }
  }
  return <details className="operations-disclosure"><summary>Forecast settings</summary>
    <form className="operations-form" onSubmit={submit}>
      <p>Review the provisional activity times, probabilities and working windows. Forecast booking rules apply only to the simulation.</p>
      <div className="operations-fields">
        {[["iterations", "Simulations", 100, 5000], ["prepHours", "Prepare up to hours before pickup", 0.25, 72],
          ["returnHours", "Hours to process return", 0.25, 72], ["contingencyMinutes", "Contingency minutes", 0, 120]].map(([key, label, min, max]) =>
          <label key={key}>{label}<input type="number" min={min} max={max} step="0.25" value={config[key]} required
            onChange={event => setConfig({ ...config, [key]: Number(event.target.value) })} /></label>)}
      </div>
      <label className="operations-checkbox"><input type="checkbox" checked={config.autoLearn}
        onChange={event => setConfig({ ...config, autoLearn: event.target.checked })} />Blend tracked labor with configured estimates</label>
      <label className="operations-checkbox"><input type="checkbox" checked={config.useHistoricalCancellation}
        onChange={event => setConfig({ ...config, useHistoricalCancellation: event.target.checked })} />Include historical cancellations in simulated workload</label>
      <div className="operations-table"><table>
        <caption>Activity assumptions</caption>
        <thead><tr>{["Activity", "Minutes", "Minimum", "Maximum", "Probability %", "Enabled", "Manual only"].map(name => <th key={name}>{name}</th>)}</tr></thead>
        <tbody>{Object.entries(config.activities).map(([key, activity]) => <tr key={key}>
          <th scope="row">{metadata.activities[key][0]}</th>
          {["minutes", "min", "max", "probability", "enabled", "manual"].map(field => {
            const toggle = field === "enabled" || field === "manual";
            const update = value => setConfig({ ...config, activities: { ...config.activities, [key]: { ...activity, [field]: value } } });
            return <td key={field}><input aria-label={`${metadata.activities[key][0]} ${field}`}
              {...(toggle ? { type: "checkbox", checked: activity[field], onChange: event => update(event.target.checked) } :
                { type: "number", min: 0, max: field === "probability" ? 100 : 720, step: "0.01",
                  value: field === "probability" ? Math.round(activity[field] * 10000) / 100 : activity[field], required: true,
                  onChange: event => update(Number(event.target.value) / (field === "probability" ? 100 : 1)) })} /></td>;
          })}
        </tr>)}</tbody>
      </table></div>
      <div className="operations-table"><table>
        <caption>Listing restrictions · verify these against Turo before enabling predictions</caption>
        <thead><tr>{["Vehicle", "Verified", "Notice h", "Min trip h", "Max trip h", "Buffer h", "Airport", "Snoozed", "Blackout dates"].map(name => <th key={name}>{name}</th>)}</tr></thead>
        <tbody>{metadata.vehicles.map(vehicle => {
          const rule = config.listingRules[vehicle.id] || { confirmed: false, advanceHours: 24, minHours: 24, maxHours: 720, bufferHours: 4, airport: false, snoozed: false, blackoutDates: [] };
          const update = (field, value) => setConfig({ ...config, listingRules: { ...config.listingRules, [vehicle.id]: { ...rule, [field]: value } } });
          return <tr key={vehicle.id}><th scope="row">{vehicle.name}</th>
            {["confirmed", "advanceHours", "minHours", "maxHours", "bufferHours", "airport", "snoozed", "blackoutDates"].map(field => {
              const toggle = ["confirmed", "airport", "snoozed"].includes(field);
              return <td key={field}><input aria-label={`${vehicle.name} ${field}`}
                {...(toggle ? { type: "checkbox", checked: rule[field], onChange: event => update(field, event.target.checked) } :
                  field === "blackoutDates" ? { type: "text", placeholder: "YYYY-MM-DD", defaultValue: rule[field].join(", "),
                    onBlur: event => update(field, event.target.value.split(",").map(value => value.trim()).filter(Boolean)) } :
                  { type: "number", min: 0, max: 2160, step: "0.25", value: rule[field], onChange: event => update(field, Number(event.target.value)) })} /></td>;
            })}
          </tr>;
        })}</tbody>
      </table></div>
      <label>Working windows, date overrides and location travel durations
        <textarea rows="12" spellCheck="false" value={advanced} onChange={event => setAdvanced(event.target.value)} />
      </label>
      <p>Weekdays start Monday. Each day accepts capacity hours, working windows and unavailable windows. Date overrides use YYYY-MM-DD keys. Travel rules use a location substring, starting and ending hours, and round-trip minutes.</p>
      <button disabled={busy}>Save forecast settings</button>
      {error && <p role="alert">{error}</p>}
    </form>
  </details>;
}

function LaborEntry({ metadata, save, busy }) {
  const [timer, setTimer] = useState(null);
  const [minutes, setMinutes] = useState("");
  return <details className="operations-disclosure"><summary>Log actual labor</summary>
    <form className="operations-form" onSubmit={event => {
      event.preventDefault();
      const form = Object.fromEntries(new FormData(event.currentTarget));
      save({ ...form, workedAt: new Date().toISOString(), minutes: form.minutes });
    }}>
      <div className="operations-fields">
        <label>Vehicle<select name="vehicleId" required><option value="">Select vehicle</option>{metadata.vehicles.map(vehicle =>
          <option key={vehicle.id} value={vehicle.id}>{vehicle.name}</option>)}</select></label>
        <label>Trip ID, if known<input name="tripId" inputMode="numeric" /></label>
        <label>Activity<select name="activity">{Object.entries(metadata.activities).map(([key, item]) => <option key={key} value={key}>{item[0]}</option>)}</select></label>
        <label>Minutes<input name="minutes" type="number" min="0" max="1440" step="0.01" value={minutes} onChange={event => setMinutes(event.target.value)} /></label>
        <label>Work time in Central time<input name="workedLocal" type="datetime-local" /></label>
        <label>Location<select name="location">{["local", "airport", "shop", "other"].map(location => <option key={location}>{location}</option>)}</select></label>
        <label>Outcome<select name="status"><option value="completed">Complete</option><option value="pending">Pending</option><option value="skipped">Skipped</option></select></label>
      </div>
      <label>Notes<input name="notes" maxLength="1000" /></label>
      <div className="operations-controls">
        <button type="button" onClick={() => {
          if (timer) { setMinutes(String(Math.max(0.01, Math.round((Date.now() - timer) / 600) / 100))); setTimer(null); }
          else setTimer(Date.now());
        }}>{timer ? "Stop timer" : "Start timer"}</button>
        <button disabled={busy || Boolean(timer)}>Save labor entry</button>
      </div>
    </form>
    <Table headings={["Activity", "Recorded", "Minutes", "Outcome"]} rows={metadata.actuals.map(entry => ({
      key: entry.id, cells: [metadata.activities[entry.activity]?.[0] || entry.activity, time(entry.worked_at), number(entry.minutes), entry.status],
    }))} />
  </details>;
}

function Historical({ history }) {
  const distributions = [["Booking lead time", history.lead], ["Rental length", history.duration], ["Time between rentals", history.idle]];
  return <section>
    <h2>Historical weekday analysis</h2>
    <p>{history.start} through the day before {history.end} · Labor reconstructed from activity estimates</p>
    <Table headings={["Weekday", "Days", "Avg h", "Median h", "P75 h", "P90 h", "Bookings", "Departures", "Returns", "Airport", "Peak hour", "Over capacity", "Concurrent", "Idle exposure"]}
      rows={history.weekdays.map(day => ({
        key: day.weekday, cells: [weekdayNames[day.weekday - 1], day.days, day.average, day.median, day.p75, day.p90, day.bookings,
          day.departures, day.returns, day.airport, day.days && day.hours.some(Boolean) ? `${day.peakHour}:00` : "—",
          percent(day.days ? day.aboveCapacity / day.days : null), percent(day.days ? day.concurrent / day.days : null), day.exposure],
      }))} />
    <p>{history.sameDay} same-day turnarounds · {history.airportDepartures} airport departures · {history.airportReturns} airport returns ·
      {" "}{history.cancellations} cancellations ({percent(history.reservations ? history.cancellations / history.reservations : null)}) and
      {" "}{history.changes} modifications ({percent(history.reservations ? history.changes / history.reservations : null)}), including {history.extensions} extensions across {history.reservations} dated bookings</p>
    <p>{percent(history.lastMinute)} of dated bookings came within 24 hours of departure. Historical fleet utilization {percent(history.fleetUtilization)}.</p>
    <Table headings={["Distribution", "Observations", "Average h", "P10 h", "Median h", "P90 h"]} rows={distributions.map(([label, row]) => ({
      key: label, cells: [label, row.count, number(row.average), row.count ? row.p10 : "—", row.count ? row.p50 : "—", row.count ? row.p90 : "—"],
    }))} />
    {history.months && <details><summary>Seasonality, recent demand and vehicle utilization</summary>
      <p>Departures per available fleet vehicle-day over the last 30 observed days {number(history.recent?.departuresPerVehicleDay)}, compared with {number(history.prior?.departuresPerVehicleDay)} in the preceding period.</p>
      <Table headings={["Month", "Observed days", "Bookings", "Departures", "Returns", "Airport", "Departures / vehicle-day", "Avg labor h"]}
        rows={history.months.map(row => ({ key: row.month, cells: [new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(new Date(Date.UTC(2026, row.month - 1, 1))), row.days, row.bookings, row.departures, row.returns, row.airport, number(row.departuresPerVehicleDay), number(row.averageLabor)] }))} />
      <Table headings={["Vehicle", "Historical utilization"]} rows={history.utilization.map(row => ({ key: row.id, cells: [row.name, percent(row.utilization)] }))} />
    </details>}
    <details><summary>Booking and trip activity by hour</summary>
      <Table headings={["Central hour", "Bookings created", "Departures", "Returns"]} rows={history.bookingHours.map((bookings, hour) => ({
        key: hour, cells: [`${hour}:00`, bookings, history.startHours[hour], history.returnHours[hour]],
      }))} />
    </details>
  </section>;
}

function Timeline({ forecast, selectedDay, clear }) {
  const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" });
  const matches = item => !selectedDay || dayKey.format(new Date(item.assigned ?? item.earliest)) === selectedDay ||
    dayKey.format(new Date(item.at)) === selectedDay;
  const [showPredicted, setShowPredicted] = useState(false);
  const entries = [...forecast.timeline, ...(showPredicted ? forecast.illustrative || [] : [])].filter(matches)
    .sort((a, b) => (a.assigned ?? a.earliest) - (b.assigned ?? b.earliest));
  return <section>
    <div className="operations-section-header"><h2>Operational timeline</h2>
      {selectedDay && <button onClick={clear}>Clear {displayDate(selectedDay)} filter</button>}
    </div>
    <label className="operations-checkbox"><input type="checkbox" checked={showPredicted} onChange={event => setShowPredicted(event.target.checked)} />
      Include an illustrative predicted schedule</label>
    {entries.length ? <Table headings={["Activity", "Vehicle", "Location", "Earliest", "Deadline", "Minutes", "Suggested time", "Work type"]}
      rows={entries.map((item, i) => ({
        key: `${item.vehicleId}:${item.at}:${i}`, cells: [item.activity, item.vehicle || "Unlinked vehicle", item.location || "Unspecified",
          time(item.earliest), time(item.deadline), number(item.minutes), item.conflict ? <strong className="operations-risk">No feasible slot</strong> : time(item.assigned),
          `${item.predicted ? "Illustrative" : item.outstanding ? "Outstanding" : item.conditional ? "Conditional" : "Scheduled"} · ${item.fixed ? "Time-specific" : "Flexible"}`],
      }))} /> : <p>No activities in this view.</p>}
    {forecast.consolidation.length > 0 && <details><summary>Potential airport coordination</summary>
      {forecast.consolidation.map((pair, i) => <p key={i}>{pair.departure} delivery and {pair.return} retrieval near {time(pair.at)}.
        {" "}Up to {pair.potentialMinutes} minutes may be saved if vehicle transport and handoff timing can be arranged.</p>)}
    </details>}
  </section>;
}

export default function OperationsForecast({ onBack }) {
  const [horizon, setHorizon] = useState("14d");
  const [period, setPeriod] = useState("all");
  const [report, setReport] = useState(null);
  const [metadata, setMetadata] = useState(null);
  const [scenario, setScenario] = useState(null);
  const [selectedDay, setSelectedDay] = useState(null);
  const [accuracy, setAccuracy] = useState(null);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const pageVersion = useRef(0);
  const timeline = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    const version = ++pageVersion.current;
    const load = async () => {
      try {
        const result = await request(`?${new URLSearchParams({ horizon, period })}`, { signal: controller.signal });
        if (controller.signal.aborted || pageVersion.current !== version) return;
        setReport(result);
        if (result.refreshing) timer = setTimeout(load, 2500);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure.message);
      }
    };
    setReport(null);
    setScenario(null);
    setSelectedDay(null);
    setError("");
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [horizon, period]);
  useEffect(() => {
    const controller = new AbortController();
    request("/settings", { signal: controller.signal }).then(setMetadata).catch(failure => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, []);

  async function perform(label, action) {
    setBusy(label);
    setError("");
    setNotice("");
    try { await action(); }
    catch (failure) { setError(failure.message); }
    finally { setBusy(""); }
  }
  const refresh = async () => {
    ++pageVersion.current;
    setReport(await request("/refresh", { method: "POST", body: { horizon, period } }));
    setScenario(null);
  };
  const forecast = scenario?.forecast || report?.forecast;
  const executive = forecast?.executive;
  const surge48 = forecast?.surge.find(row => row.hours === 48);
  const compare = scenario?.baseline;
  const selectDay = day => { setSelectedDay(day); timeline.current?.scrollIntoView({ block: "start", behavior: "smooth" }); };
  const riskSummary = compare && [
    ["Expected next 7 days", hours(executive.expected), hours(compare.executive.expected)],
    ["P90 next 7 days", hours(executive.p90), hours(compare.executive.p90)],
    ["Three or more extra departures in 48 hours", percent(surge48.thresholds[2]), percent(compare.surge.find(row => row.hours === 48).thresholds[2])],
    ["Days likely over capacity", executive.violations, compare.executive.violations],
    ["Days with likely scheduling conflicts", executive.conflicts, compare.executive.conflicts],
    ["Expected additional departures", executive.departureVolume, compare.executive.departureVolume],
  ];

  return <div className="metrics-panel operations-forecast">
    <header>
      <button className="operations-back" onClick={onBack}>Back to Metrics</button>
      <h1>Operations Forecast</h1>
      <div className="operations-controls">
        <label>Forecast <select value={horizon} disabled={Boolean(busy)} onChange={event => setHorizon(event.target.value)}>
          {horizons.map(([value, title]) => <option key={value} value={value}>{title}</option>)}</select></label>
        <label>History <select value={period} disabled={Boolean(busy)} onChange={event => setPeriod(event.target.value)}>
          {historyPeriods.map(([value, title]) => <option key={value} value={value}>{title}</option>)}</select></label>
        <button disabled={Boolean(busy)} onClick={() => perform("Refreshing forecast…", refresh)}>Refresh forecast</button>
      </div>
      {forecast && <p>Central time · Calculated {time(forecast.generatedAt)}{report?.stale && " · Saved forecast, refresh due"}</p>}
      {busy && <p role="status">{busy}</p>}{notice && <p role="status">{notice}</p>}{error && <p className="operations-risk" role="alert">{error}</p>}
    </header>
    {!forecast && !error && <p role="status">Calculating operations forecast…</p>}
    {forecast && <>
      <section>
        <h2>{compare ? "Hypothetical scenario" : "Executive summary"}</h2>
        {!forecast.coverage.adequate && <p className="operations-risk">Committed workload only. Incremental forecasts need 14 observed days and at least five completed rental windows.</p>}
        {forecast.coverage.adequate && !forecast.coverage.eligible && <p className="operations-risk">Historical demand is estimable, but no vehicles are currently feasible for additional bookings.</p>}
        {forecast.coverage.inferredRules > 0 && <p>{forecast.coverage.inferredRules} listings use observed rental durations, lead times and handoff types. Confirmed listing rules refine these estimates. Confidence is limited pending confirmation.</p>}
        {forecast.coverage.demandModel === "weekday_departures" && <p>Forecast based on weekday departures, observed rental lengths, and available fleet exposure. Booking arrival estimates are unavailable in this view.</p>}
        <dl className="operations-kpis">
          {[["Expected labor · 7 days", hours(executive.expected)], ["Committed labor · 7 days", hours(executive.committed)],
            ["Predicted additional labor · 7 days", hours(executive.additional)],
            ["P90 labor · 7 days", hours(executive.p90)], ["Busiest day", displayDate(executive.busiest)],
            ["Highest-risk day", displayDate(executive.riskiest)], ["Idle vehicles without upcoming bookings", executive.idle],
            ["Three or more extra departures · 48 h", percent(forecast.coverage.predictionAvailable ? surge48.thresholds[2] : null)],
            ["Airport travel · 7 days", hours(executive.airportHours)], ["Days likely over capacity", executive.violations]].map(([label, value]) =>
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
        {forecast.daily.some(day => day.additional > 0) && <div>
          <h3>Advance preparation</h3>
          <ul>{[...forecast.daily].filter(day => day.additional > 0)
            .sort((a, b) => b.over - a.over || Number(b.committedDepartures === 0) - Number(a.committedDepartures === 0) || b.additional - a.additional).slice(0, 5).map(day => (
              <li key={day.date}><strong>{displayDate(day.date)}</strong> · {number(day.additionalDepartures)} additional departures, {hours(day.additional)} incremental labor, {percent(day.over)} chance of exceeding capacity. {day.committedDepartures === 0 && "No confirmed departures. "}
                {day.percentiles[90] > day.capacity ? `Reserve ${hours(day.percentiles[90] - day.capacity)} additional capacity for the P90 scenario. ` : "Keep existing preparation capacity available. "}Historical weekday workload averages {hours(day.historicalLabor)}.{day.holiday && ` Holiday travel period: ${day.holiday.split(":")[0]}.`}</li>
            ))}</ul>
        </div>}
        {riskSummary && <Table headings={["Measure", "Hypothetical", "Baseline"]} rows={riskSummary.map(row => ({ key: row[0], cells: row }))} />}
      </section>
      <section>
        <h2>Daily workload forecast</h2>
        <WorkloadChart days={forecast.daily} selectDay={selectDay} />
        <Table headings={["Day", "Scheduled h", "Conditional h", "Predicted h", "New bookings", "Extra departures", "Extra returns", "Extra airport deliveries", "Extra airport handoffs", "Unconstrained extra departures", "Departures", "Returns", "Airport trips", "Idle eligible", "Active h", "Travel h", "Expected h", "Historical weekday h", "P90", "Capacity h", "Over capacity", "Conflicts", "Evidence"]}
          rows={forecast.daily.map(day => ({ key: day.date, cells: [
            <button onClick={() => selectDay(day.date)}>{displayDate(day.date)}</button>, number(day.confirmed), number(day.conditional), number(day.additional),
            number(day.additionalBookings), number(day.additionalDepartures), number(day.additionalReturns), number(day.additionalAirportDeliveries), number(day.additionalAirport), number(day.unconstrainedDepartures), number(day.departures), number(day.returns),
            number(day.airport), day.available, day.active, day.travel, day.expected, number(day.historicalLabor), day.percentiles[90], day.capacity,
            percent(day.over), percent(day.conflict), day.confidence,
          ] }))} />
      </section>
      <Heatmap forecast={forecast} />
      <section>
        <h2>Fleet exposure and surge risk</h2>
        <Table headings={["Window", "Expected new bookings", "At least 1", "At least 2", "At least 3", "At least 4", "All idle vehicles"]}
          caption="Thresholds count additional departures"
          rows={forecast.surge.map(row => ({ key: row.hours, cells: [`${row.hours} h`, forecast.coverage.predictionAvailable ? number(row.bookings) : "—",
            ...row.thresholds.map(p => percent(forecast.coverage.predictionAvailable ? p : null)),
            percent(forecast.coverage.predictionAvailable && forecast.coverage.predictionIdle ? row.all : null)] }))} />
        <Table headings={["Vehicle", "Readiness", "Idle h", "Next reservation", "Earliest eligible departure", "New booking", "Additional departure", "Incremental labor"]}
          rows={forecast.fleet.map(vehicle => ({ key: vehicle.id, cells: [vehicle.name, vehicle.readiness, number(vehicle.idleHours), time(vehicle.next),
            time(vehicle.earliest), percent(vehicle.booking), percent(vehicle.departure), hours(vehicle.labor)] }))} />
        {forecast.coverage.predictionAvailable && <Table headings={["Additional departures", "Probability"]}
          rows={forecast.distribution.map(([count, p]) => ({ key: count, cells: [count, percent(p)] }))} />}
      </section>
      <div ref={timeline}><Timeline forecast={forecast} selectedDay={selectedDay} clear={() => setSelectedDay(null)} /></div>
      <Historical history={forecast.history} />
      <section>
        <h2>Operational briefing</h2>
        <button disabled={Boolean(busy) || Boolean(compare) || !report?.id} onClick={() => perform("Generating briefing…", async () => {
          const briefing = await request(`/briefing/${report.id}`, { method: "POST", body: { refresh: Boolean(report.briefing) } });
          setReport(current => ({ ...current, briefing }));
        })}>{report?.briefing ? "Refresh AI briefing" : "Generate AI briefing"}</button>
        {!compare && report?.briefing && <dl>{Object.entries(report.briefing.content).map(([key, value]) =>
          <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>}
      </section>
      <details className="operations-disclosure"><summary>Forecast methodology and data quality</summary>
        <p>{forecast.iterations.toLocaleString()} simulations resample daily historical launch patterns. Chronological validation weights weekday, recent, month, week-of-month and holiday cohorts; fleet ownership exposure normalizes volumes. Existing departures reduce the remaining demand, and observed lead times determine whether a booking could still arrive.</p>
        <p>When booking timestamps are sparse, observed rental lengths and launch times estimate departure and return workload. Booking creation estimates remain unavailable. Feasible demand respects confirmed listing restrictions and current vehicle availability; unconfirmed rules use observed trip characteristics.</p>
        {forecast.history.demandValidation && <Table headings={["Historical pattern", "Validation days", "Demand MAE per vehicle", "Relative weight"]} rows={Object.entries(forecast.history.demandValidation).map(([name, score]) => ({ key: name, cells: [name, score.days, number(score.mae), number(score.weight)] }))} />}
        <p>{forecast.coverage.sample} dated noncanceled bookings. Observed return timestamps cover {forecast.history.actualReturns} historical return events.
          {" "}Scheduled times supply the remaining history. Work windows are evaluated in 15-minute slots for one operator.</p>
        {(forecast.coverage.missingLocations > 0 || forecast.coverage.unlinked > 0) && <p>
          {forecast.coverage.missingLocations} scheduled handoffs have unknown locations, so travel for those handoffs is unestimated.
          {" "}{forecast.coverage.unlinked} reservations have no matching fleet vehicle.
        </p>}
        <p>Historical labor is reconstructed. Fleet exposure uses acquisition dates and falls back to first observed trips. {forecast.coverage.censoredHistoryDays ?? 0} days without observed launch opportunity are excluded from demand fitting. Historical listing settings, downtime and full booking revision history are incomplete. Booking arrival estimates include {forecast.coverage.bookingLookaheadDays ?? 0} additional days of departure lookahead based on historical lead times. Historical backtests reconstruct reservations from timestamped messages; capacity and labor settings use current configuration.</p>
        <Table headings={["Activity", "Configured min", "Measured avg", "Measured P50", "Measured P90", "Samples"]}
          rows={Object.entries(forecast.actuals).map(([key, row]) => ({ key, cells: [forecast.activities[key][0],
            metadata?.config.activities[key].minutes ?? "—", row.count ? row.average : "—", row.count ? row.p50 : "—",
            row.count ? row.p90 : "—", row.count] }))} />
        <button disabled={Boolean(busy)} onClick={() => perform("Loading forecast accuracy…", async () => setAccuracy(await request("/accuracy")))}>Load forecast accuracy</button>
        {accuracy?.backtest && <>
          <h3>Historical backtest</h3>
          <p>{accuracy.backtest.origins} historical forecast origins · {accuracy.backtest.datedTrips} of {accuracy.backtest.totalTrips} trips have booking timestamps. Labor and capacity scores use reconstructed operational work; logged labor may be incomplete.</p>
          <Table headings={["Days ahead", "Samples", "Booking MAE", "Booking bias", "Departure MAE", "Departure bias", "Return MAE", "Committed departure MAE", "Labor MAE h", "Labor bias h", "Committed labor MAE h", "Capacity accuracy", "Committed capacity accuracy", "P90 coverage", "Logged days", "Logged labor MAE h", "Logged P90 coverage"]}
            rows={accuracy.backtest.rows.map(row => ({ key: row.lead, cells: [row.lead, row.count, number(row.bookingError), number(row.bookingBias), number(row.departureError), number(row.departureBias), number(row.returnError), number(row.committedError), number(row.laborError), number(row.laborBias), number(row.committedLaborError), percent(row.capacityAccuracy), percent(row.committedCapacityAccuracy), percent(row.p90Coverage), row.measuredDays, number(row.measuredError), percent(row.measuredP90Coverage)] }))} />
        </>}
        {accuracy && ((accuracy.saved || accuracy).length ? <Table headings={["Horizon", "Snapshots", "Departure MAE", "Return MAE", "Departure bias", "Return bias", "Committed MAE", "Weekday MAE", "Exposure MAE",
          "Logged labor days", "Labor MAE h", "Labor bias h", "P90 coverage", "Capacity accuracy", "Surge Brier"]}
          rows={(accuracy.saved || accuracy).map(row => ({ key: row.horizon, cells: [row.horizon, row.count, number(row.departureError), number(row.returnError),
            number(row.departureBias), number(row.returnBias), number(row.committedError), number(row.weekdayError), number(row.exposureError), row.measuredDays,
            number(row.measuredError), number(row.measuredBias), percent(row.coverage), percent(row.capacityAccuracy), number(row.surgeBrier)] }))} />
          : <p>Accuracy will appear after saved forecast periods complete and return records settle.</p>)}
      </details>
    </>}
    {metadata && <>
      <ScenarioForm vehicles={metadata.vehicles} settings={metadata.config} busy={Boolean(busy)}
        run={draft => perform("Running scenario…", async () => {
          setScenario(await request("/scenario", { method: "POST", body: { horizon, period, scenario: draft } }));
          setSelectedDay(null);
        })} clear={() => setScenario(null)} />
      <ForecastSettings metadata={metadata} busy={Boolean(busy)} save={config => perform("Saving settings…", async () => {
        const saved = await request("/settings", { method: "PUT", body: config });
        setMetadata(current => ({ ...current, config: saved }));
        await refresh();
        setNotice("Forecast settings saved.");
      })} />
      <LaborEntry metadata={metadata} busy={Boolean(busy)} save={entry => perform("Saving labor…", async () => {
        await request("/labor", { method: "POST", body: entry });
        setMetadata(await request("/settings"));
        setNotice("Labor entry saved.");
      })} />
    </>}
  </div>;
}
