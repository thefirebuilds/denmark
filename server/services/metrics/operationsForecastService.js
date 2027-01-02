const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const { createHash } = require("node:crypto");
const { DateTime } = require("luxon");
const { isNonOwnedVehicle } = require("../vehicles/nonOwnedVehicles");
const { runForecast, backtestForecast, normalizeConfig, defaults, ACTIVITIES, HORIZONS, PERIODS, ZONE, bounds } = require("./operationsForecastEngine");

if (!isMainThread) {
  try {
    parentPort.postMessage({ result: workerData.options.backtest ? backtestForecast(workerData.input) : runForecast(workerData.input, workerData.options) });
  } catch (error) {
    parentPort.postMessage({ error: error.message, statusCode: error.statusCode });
  }
}

const tripVehicleJoin = `LEFT JOIN LATERAL (
        SELECT id, nickname
        FROM (
          SELECT candidate.id, candidate.nickname, candidate.is_active, count(*) OVER () AS candidates
          FROM vehicles candidate
          WHERE candidate.turo_vehicle_id = t.turo_vehicle_id
            OR (t.turo_vehicle_id IS NULL AND (
              LOWER(TRIM(candidate.nickname)) = LOWER(TRIM(t.vehicle_name))
              OR LOWER(TRIM(candidate.turo_vehicle_name)) = LOWER(TRIM(t.vehicle_name))
              OR EXISTS (
                SELECT 1 FROM vehicle_aliases va WHERE va.vehicle_id = candidate.id AND va.active
                  AND LOWER(TRIM(va.alias)) = LOWER(TRIM(t.vehicle_name))
              )
            ))
        ) matching
        WHERE t.turo_vehicle_id IS NOT NULL OR candidates = 1
        ORDER BY is_active DESC, id LIMIT 1
      ) v ON true`;

const SETTINGS_KEY = "metrics.operationsForecast.config";
const CACHE_AGE = 30 * 60000;
const VERSION = 4;
let schema;
const running = new Map();
const refreshFailures = new Map();
const sourceVersions = new WeakMap();

function ensureSchema(db) {
  if (!schema) {
    schema = db.query(`
      CREATE TABLE IF NOT EXISTS operations_labor_entries (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        vehicle_id bigint NOT NULL REFERENCES vehicles(id),
        trip_id integer REFERENCES trips(id) ON DELETE SET NULL,
        activity text NOT NULL,
        worked_at timestamptz NOT NULL,
        minutes numeric(7,2) NOT NULL CHECK (minutes >= 0 AND minutes <= 1440),
        location_category text NOT NULL CHECK (location_category IN ('local','airport','shop','other')),
        status text NOT NULL CHECK (status IN ('pending','completed','skipped')),
        notes text,
        created_at timestamptz NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS operations_labor_worked_at_idx ON operations_labor_entries(worked_at);
      CREATE TABLE IF NOT EXISTS operations_forecast_snapshots (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        horizon text NOT NULL,
        history_period text NOT NULL,
        source_version text NOT NULL,
        calculated_at timestamptz NOT NULL,
        forecast jsonb NOT NULL,
        briefing jsonb,
        UNIQUE (horizon, history_period, source_version, calculated_at)
      );
      CREATE INDEX IF NOT EXISTS operations_forecast_latest_idx
        ON operations_forecast_snapshots(horizon, history_period, calculated_at DESC);
    `).catch(error => { schema = null; throw error; });
  }
  return schema;
}

function invalid(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

async function settings(db) {
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = $1", [SETTINGS_KEY]);
  return normalizeConfig(rows[0]?.value || defaults);
}

async function saveSettings(db, input) {
  const config = normalizeConfig(input);
  await db.query(`INSERT INTO app_settings(key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [SETTINGS_KEY, JSON.stringify(config)]);
  return config;
}

async function inputs(db, now) {
  const [vehicleResult, tripResult, laborResult, config] = await Promise.all([
    db.query(`
      SELECT v.id::text, v.nickname, v.turo_vehicle_name,
        ARRAY(SELECT va.alias FROM vehicle_aliases va WHERE va.vehicle_id = v.id AND va.active) AS aliases,
        COALESCE(v.nickname, v.turo_vehicle_name, v.make || ' ' || v.model, v.id::text) AS name,
        v.onboarding_date, v.retired_at,
        v.is_active AND v.trip_eligible AND v.turo_vehicle_id IS NOT NULL
          AND (v.retired_at IS NULL OR v.retired_at > (NOW() AT TIME ZONE 'America/Chicago')::date) AS eligible,
        NOT v.in_service OR COALESCE(task.blocked, false) AS blocked,
        COALESCE(task.cleaning, false) AS needs_cleaning,
        COALESCE(task.fuel, false) AS needs_fuel,
        COALESCE(task.inspection, false) AS needs_inspection,
        EXISTS (SELECT 1 FROM trips t WHERE t.turo_vehicle_id = v.turo_vehicle_id AND t.deleted_at IS NULL
          AND t.workflow_stage = 'ready_for_handoff' AND t.trip_start >= NOW()) AS ready
      FROM vehicles v
      LEFT JOIN LATERAL (
        SELECT bool_or(mt.blocks_rental) AS blocked,
          bool_or((mt.task_type IN ('cleaning','vehicle_prep') OR r.rule_code = 'cleaning') AND NOT EXISTS (
            SELECT 1 FROM maintenance_events me LEFT JOIN maintenance_rules er ON er.id = me.rule_id
            WHERE me.vehicle_vin = mt.vehicle_vin AND COALESCE(er.rule_code, me.event_type) = 'cleaning'
              AND me.result IN ('pass','performed') AND me.performed_at AT TIME ZONE 'UTC' >= mt.created_at
          )) AS cleaning,
          bool_or(mt.task_type IN ('refuel','refueling','fuel')) AS fuel,
          bool_or(mt.task_type IN ('post_trip_condition_review','battery_voltage_inspection')) AS inspection
        FROM maintenance_tasks mt LEFT JOIN maintenance_rules r ON r.id = mt.rule_id
        WHERE mt.vehicle_vin = v.vin AND mt.status IN ('open','scheduled','in_progress','deferred')
      ) task ON true ORDER BY name, v.id
    `),
    db.query(`
      WITH booking AS (
        SELECT DISTINCT ON (reservation_id) reservation_id, message_timestamp AS booked_at, trip_start, trip_end, pickup_location, return_location
        FROM messages WHERE message_type = 'trip_booked' AND reservation_id IS NOT NULL
          AND message_timestamp IS NOT NULL ORDER BY reservation_id, message_timestamp, id
      ), changes AS (
        SELECT reservation_id, count(*) > 0 AS changed, max(trip_end) AS max_end
        FROM messages WHERE message_type = 'trip_changed' AND reservation_id IS NOT NULL GROUP BY reservation_id
      ), versions AS (
        SELECT reservation_id, jsonb_agg(jsonb_build_object('at', message_timestamp, 'start', trip_start, 'end', trip_end,
          'pickup', pickup_location, 'return', return_location) ORDER BY message_timestamp, id) AS booking_versions
        FROM messages WHERE message_type IN ('trip_booked','trip_changed') AND reservation_id IS NOT NULL
          AND message_timestamp IS NOT NULL GROUP BY reservation_id
      ), cancellations AS (
        SELECT reservation_id, min(message_timestamp) AS cancellation_observed_at FROM messages
        WHERE message_type IN ('trip_canceled','trip_cancelled') AND reservation_id IS NOT NULL GROUP BY reservation_id
      ), starts AS (
        SELECT trip_id, min(changed_at) AS started_at FROM trip_stage_history
        WHERE next_stage = 'in_progress' AND changed_by IN ('system:dimo','system:bouncie','system:telemetry') GROUP BY trip_id
      )
      SELECT t.id, v.id::text AS vehicle_id, COALESCE(v.nickname, t.vehicle_name) AS vehicle_name,
        t.trip_start, t.trip_end, t.returned_at, t.status, t.workflow_stage, t.closed_out, t.canceled_at,
        COALESCE(NULLIF(TRIM(t.pickup_location),''), locations.pickup_location) AS pickup_location,
        COALESCE(NULLIF(TRIM(t.return_location),''), locations.return_location) AS return_location,
        booking.booked_at, booking.trip_start AS original_start, booking.trip_end AS original_end, changes.changed,
        booking.pickup_location AS original_pickup, booking.return_location AS original_return, versions.booking_versions,
        cancellations.cancellation_observed_at,
        changes.max_end > booking.trip_end AS extended, starts.started_at
      FROM trips t
      ${tripVehicleJoin}
      LEFT JOIN booking ON booking.reservation_id = t.reservation_id
      LEFT JOIN changes ON changes.reservation_id = t.reservation_id
      LEFT JOIN versions ON versions.reservation_id = t.reservation_id
      LEFT JOIN cancellations ON cancellations.reservation_id = t.reservation_id
      LEFT JOIN starts ON starts.trip_id = t.id
      LEFT JOIN LATERAL (
        SELECT NULLIF(TRIM(m.pickup_location),'') AS pickup_location, NULLIF(TRIM(m.return_location),'') AS return_location
        FROM messages m WHERE m.reservation_id = t.reservation_id AND m.message_type IN ('trip_booked','trip_changed')
          AND (NULLIF(TRIM(m.pickup_location),'') IS NOT NULL OR NULLIF(TRIM(m.return_location),'') IS NOT NULL)
        ORDER BY m.message_timestamp DESC NULLS LAST, m.id DESC LIMIT 1
      ) locations ON true
      WHERE t.deleted_at IS NULL AND t.trip_start IS NOT NULL AND t.trip_end > t.trip_start
      ORDER BY t.trip_start, t.id
    `),
    db.query(`SELECT id, vehicle_id::text, trip_id, activity, worked_at, minutes::float, location_category, status, notes
      FROM operations_labor_entries ORDER BY worked_at DESC, id DESC`),
    settings(db),
  ]);
  return { now, vehicles: vehicleResult.rows.filter(vehicle => !isNonOwnedVehicle(vehicle)),
    trips: tripResult.rows, actuals: laborResult.rows, config };
}

async function readSourceVersion(db) {
  const { rows } = await db.query(`
    SELECT (SELECT md5(string_agg(jsonb_build_array(id, turo_vehicle_id, vehicle_name, trip_start, trip_end,
        returned_at, workflow_stage, status, closed_out, canceled_at, pickup_location, return_location)::text, ',' ORDER BY id))
        FROM trips WHERE deleted_at IS NULL) AS trips,
      (SELECT md5(string_agg(jsonb_build_array(id, turo_vehicle_id, nickname, turo_vehicle_name, is_active,
        in_service, trip_eligible, onboarding_date, retired_at)::text, ',' ORDER BY id)) FROM vehicles) AS vehicles,
      (SELECT md5(string_agg(jsonb_build_array(id, vehicle_vin, blocks_rental, task_type, rule_id)::text, ',' ORDER BY id))
        FROM maintenance_tasks WHERE status IN ('open','scheduled','in_progress','deferred')) AS tasks,
      (SELECT max(updated_at) FROM maintenance_events) AS services,
      (SELECT max(updated_at) FROM vehicle_aliases) AS vehicle_aliases,
      (SELECT max(id) FROM messages WHERE message_type IN ('trip_booked','trip_changed','trip_canceled')) AS messages,
      (SELECT max(created_at) FROM operations_labor_entries) AS labor,
      (SELECT updated_at FROM app_settings WHERE key = $1) AS config
  `, [SETTINGS_KEY]);
  return createHash("sha256").update(JSON.stringify([VERSION, rows[0]])).digest("hex");
}

function sourceVersion(db, refresh) {
  const current = sourceVersions.get(db);
  if (!refresh && current && Date.now() < current.expires) return current.read;
  const entry = { expires: Date.now() + 20000, read: readSourceVersion(db) };
  sourceVersions.set(db, entry);
  void entry.read.catch(() => {
    if (sourceVersions.get(db) === entry) sourceVersions.delete(db);
  });
  return entry.read;
}

function calculate(input, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { input, options } });
    const timeout = setTimeout(() => { void worker.terminate(); reject(invalid("Forecast calculation timed out.", 503)); }, 60000);
    timeout.unref();
    worker.once("message", message => {
      clearTimeout(timeout);
      if (message.error) reject(invalid(message.error, message.statusCode || 500));
      else resolve(message.result);
    });
    worker.once("error", error => { clearTimeout(timeout); reject(error); });
    worker.once("exit", code => {
      clearTimeout(timeout);
      if (code) reject(invalid("Forecast calculation stopped.", 503));
    });
  });
}

function validateRequest({ horizon = "14d", period = "all" } = {}) {
  if (!HORIZONS.includes(horizon) || !PERIODS.includes(period)) throw invalid("Invalid forecast or history horizon.");
  return { horizon, period };
}
const reportKey = ({ horizon, period }) => `${horizon}:${period}`;
async function getForecast(db, request, { refresh = false } = {}) {
  const options = validateRequest(request);
  await ensureSchema(db);
  const now = Date.now();
  const version = await sourceVersion(db, refresh);
  const { rows } = await db.query(`SELECT id, forecast, briefing, calculated_at, source_version FROM operations_forecast_snapshots
    WHERE horizon = $1 AND history_period = $2 ORDER BY calculated_at DESC LIMIT 1`, [options.horizon, options.period]);
  const saved = rows[0];
  const stale = !saved || saved.source_version !== version || now - new Date(saved.calculated_at).getTime() >= CACHE_AGE;
  if (saved && !refresh && !stale) return { id: saved.id, forecast: saved.forecast, briefing: saved.briefing, stale: false };
  const key = reportKey(options);
  if (saved && !refresh && now - (refreshFailures.get(key) || 0) < 60000) {
    return { id: saved.id, forecast: saved.forecast, briefing: saved.briefing, stale: true };
  }
  if (!running.has(key)) {
    if (running.size >= 2) {
      if (saved && !refresh) return { id: saved.id, forecast: saved.forecast, briefing: saved.briefing, stale: true };
      throw invalid("Forecast workers are busy. Try again shortly.", 503);
    }
    const work = (async () => {
      const input = await inputs(db, now);
      const forecast = await calculate(input, options);
      const { rows: inserted } = await db.query(`
        INSERT INTO operations_forecast_snapshots(horizon, history_period, source_version, calculated_at, forecast)
        VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (horizon, history_period, source_version, calculated_at)
        DO UPDATE SET forecast = EXCLUDED.forecast RETURNING id
      `, [options.horizon, options.period, version, forecast.generatedAt, JSON.stringify(forecast)]);
      refreshFailures.delete(key);
      return { id: inserted[0].id, forecast, stale: false };
    })().catch(error => {
      refreshFailures.set(key, Date.now());
      throw error;
    }).finally(() => running.delete(key));
    running.set(key, work);
  }
  const work = running.get(key);
  if (saved && !refresh) {
    void work.catch(error => console.warn("[operations forecast] refresh failed:", error.message));
    return { id: saved.id, forecast: saved.forecast, briefing: saved.briefing, stale: true, refreshing: true };
  }
  return work;
}

async function compareScenario(db, body) {
  const options = validateRequest(body);
  const scenario = body.scenario;
  if (!scenario || typeof scenario !== "object" || ![scenario.cleaned || [], scenario.snoozed || []]
    .every(ids => Array.isArray(ids) && ids.length <= 250 && ids.every(id => /^\d+$/.test(String(id))))) {
    throw invalid("Select valid vehicles for the scenario.");
  }
  await ensureSchema(db);
  if (running.has("scenario") || running.size >= 2) throw invalid("Forecast workers are busy. Try again shortly.", 503);
  const work = (async () => {
    const input = await inputs(db, Date.now());
    // One worker at a time for the comparison. The timestamp, evidence, and seeds are shared.
    const baseline = await calculate(input, options);
    const forecast = await calculate(input, { ...options, scenario: {
      cleaned: scenario.cleaned, snoozed: scenario.snoozed,
      config: scenario.config ? { ...scenario.config, iterations: input.config.iterations } : undefined,
    } });
    return { forecast, baseline: { executive: baseline.executive, surge: baseline.surge, daily: baseline.daily } };
  })().finally(() => running.delete("scenario"));
  running.set("scenario", work);
  return work;
}

async function recordLabor(db, body) {
  await ensureSchema(db);
  const workedAt = body.workedLocal
    ? DateTime.fromISO(body.workedLocal, { zone: ZONE }).toJSDate()
    : new Date(body.workedAt);
  const status = body.status || "completed";
  const minutes = status === "skipped" ? 0 : Number(body.minutes);
  const vehicleId = Number(body.vehicleId), tripId = body.tripId ? Number(body.tripId) : null;
  if (!Number.isSafeInteger(vehicleId) || vehicleId <= 0 || (tripId != null && (!Number.isSafeInteger(tripId) || tripId <= 0)) ||
      !Object.hasOwn(ACTIVITIES, body.activity) || !Number.isFinite(workedAt.getTime()) || workedAt.getTime() > Date.now() + 60000 ||
      !["local", "airport", "shop", "other"].includes(body.location) || !["pending", "completed", "skipped"].includes(status) ||
      !Number.isFinite(minutes) || minutes < (status === "completed" ? 0.01 : 0) || minutes > 1440 ||
      (body.notes != null && (typeof body.notes !== "string" || body.notes.length > 1000))) throw invalid("Check the vehicle, activity, time, and duration.");
  const { rows } = await db.query(`
    INSERT INTO operations_labor_entries(vehicle_id, trip_id, activity, worked_at, minutes, location_category, status, notes)
    SELECT v.id,$2,$3,$4,$5,$6,$7,$8 FROM vehicles v WHERE v.id = $1
      AND ($2::int IS NULL OR EXISTS (SELECT 1 FROM trips t WHERE t.id = $2 AND t.deleted_at IS NULL AND t.turo_vehicle_id = v.turo_vehicle_id))
    RETURNING id
  `, [vehicleId, tripId, body.activity, workedAt, minutes, body.location, status, body.notes || null]);
  if (!rows.length) throw invalid("Vehicle or matching trip was not found.");
  return rows[0];
}

async function getMetadata(db) {
  await ensureSchema(db);
  const [config, { rows: vehicles }, { rows: actuals }] = await Promise.all([
    settings(db),
    db.query(`SELECT id::text, COALESCE(nickname,turo_vehicle_name,id::text) AS name FROM vehicles WHERE is_active ORDER BY name`),
    db.query(`SELECT id, vehicle_id::text, trip_id, activity, worked_at, minutes::float, location_category, status, notes
      FROM operations_labor_entries ORDER BY worked_at DESC, id DESC LIMIT 30`),
  ]);
  return { config, vehicles, actuals, activities: ACTIVITIES };
}

async function briefing(db, id, { refresh = false, fetchImpl = fetch } = {}) {
  await ensureSchema(db);
  if (!/^\d+$/.test(String(id))) throw invalid("Invalid forecast version.");
  const { rows } = await db.query("SELECT forecast, briefing FROM operations_forecast_snapshots WHERE id = $1", [id]);
  const current = rows[0];
  if (!current) throw invalid("Forecast version was not found.", 404);
  if (current.briefing && !refresh) return current.briefing;
  if (!process.env.OPENAI_API_KEY) throw invalid("AI briefing is unavailable. The forecast is ready to use.", 503);
  const forecast = current.forecast;
  const previous = await db.query(`SELECT forecast->'executive' AS executive FROM operations_forecast_snapshots
    WHERE id < $1 AND horizon = $2 AND history_period = $3 ORDER BY id DESC LIMIT 1`, [id, forecast.horizon, forecast.period]);
  const payload = {
    executive: forecast.executive, previous: previous.rows[0]?.executive, coverage: forecast.coverage,
    days: forecast.daily.map(({ date, expected, capacity, over, conflict, airport, additional, committedDepartures,
      additionalDepartures, additionalReturns, additionalAirportDeliveries, historicalLabor, demandDrivers, holiday, percentiles }) => ({
      date, expected, capacity, over, conflict, airport, additional, committedDepartures, additionalDepartures, additionalReturns,
      additionalAirportDeliveries, historicalLabor, demandDrivers, holiday, p90: percentiles[90],
    })),
    surge: forecast.surge, consolidation: forecast.consolidation.map(item => ({ at: item.at, minutes: item.potentialMinutes })),
    flexible: forecast.timeline.filter(item => !item.fixed && item.conflict).slice(0, 10)
      .map(item => ({ activity: item.activity, earliest: item.earliest, deadline: item.deadline, minutes: item.minutes })),
  };
  const keys = ["workload", "risks", "preparation", "uncertainty"];
  const model = process.env.OPENAI_BUSINESS_QUESTIONS_MODEL || process.env.OPENAI_DAILY_BRIEF_MODEL || "gpt-4.1-mini";
  const response = await fetchImpl("https://api.openai.com/v1/responses", {
    method: "POST", signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, store: false, max_output_tokens: 500,
      instructions: "Brief a single fleet operator. Use the supplied evidence. Convey drivers, utilization, changes, flexibility and airport coordination. Use no numerical values in your prose. Mention lack of evidence where relevant. Text only, without instructions to execute actions.",
      input: JSON.stringify(payload),
      text: { format: { type: "json_schema", name: "operations_brief", strict: true,
        schema: { type: "object", properties: Object.fromEntries(keys.map(key => [key, { type: "string" }])), required: keys, additionalProperties: false } } },
    }),
  }).catch(() => { throw invalid("The AI provider could not generate a briefing.", 502); });
  if (!response.ok) throw invalid("The AI provider could not generate a briefing.", 502);
  let content;
  try {
    const raw = await response.json();
    content = JSON.parse(raw.output.filter(item => item.type === "message").flatMap(item => item.content)
      .filter(part => part.type === "output_text").map(part => part.text).join(""));
  } catch {
    throw invalid("The AI briefing response was incomplete.", 502);
  }
  if (!content || Object.keys(content).length !== keys.length ||
      keys.some(key => typeof content[key] !== "string" || !content[key].trim() || content[key].length > 800 || /\d/.test(content[key]))) {
    throw invalid("The AI briefing did not pass validation.", 502);
  }
  const result = { content, generatedAt: new Date().toISOString() };
  await db.query("UPDATE operations_forecast_snapshots SET briefing = $2::jsonb WHERE id = $1", [id, JSON.stringify(result)]);
  return result;
}

async function accuracy(db) {
  await ensureSchema(db);
  const [{ rows: reports }, { rows: operations }] = await Promise.all([
    db.query(`SELECT DISTINCT ON (horizon, (calculated_at AT TIME ZONE 'America/Chicago')::date)
      horizon, calculated_at, forecast FROM operations_forecast_snapshots WHERE history_period IN ('90','all')
      ORDER BY horizon, (calculated_at AT TIME ZONE 'America/Chicago')::date, calculated_at DESC`),
    db.query(`SELECT t.id, t.trip_start, t.trip_end, t.returned_at, t.workflow_stage, t.closed_out, t.canceled_at,
        COALESCE(v.nickname, t.vehicle_name) AS vehicle_name, booking.booked_at
      FROM trips t
      LEFT JOIN LATERAL (
        SELECT nickname FROM vehicles WHERE turo_vehicle_id = t.turo_vehicle_id
        ORDER BY is_active DESC, id LIMIT 1
      ) v ON true
      LEFT JOIN LATERAL (
        SELECT min(message_timestamp) AS booked_at FROM messages
        WHERE reservation_id = t.reservation_id AND message_type = 'trip_booked'
      ) booking ON true
      WHERE t.deleted_at IS NULL AND t.trip_end >= CURRENT_DATE - INTERVAL '400 days'`),
  ]);
  const { rows: labor } = await db.query("SELECT worked_at, minutes::float FROM operations_labor_entries WHERE status = 'completed'");
  const result = new Map();
  const now = Date.now();
  const dateKey = ms => DateTime.fromMillis(ms, { zone: ZONE }).toISODate();
  for (const report of reports) {
    const start = new Date(report.calculated_at).getTime();
    const end = bounds(start, report.horizon);
    if (end > now - 48 * 3600000 || start < now - 365 * 86400000) continue;
    const stats = result.get(report.horizon) || { count: 0, departureError: 0, returnError: 0,
      departureBias: 0, returnBias: 0, committedError: 0, weekdayError: 0, exposureError: 0,
      measuredDays: 0, measuredError: 0, measuredBias: 0, coverage: 0, capacityAccuracy: 0, surgeBrier: 0, surgeCount: 0 };
    stats.count++;
    const interval = value => value && new Date(value).getTime() >= start && new Date(value).getTime() < end;
    const valid = operations.filter(trip => !trip.canceled_at && trip.workflow_stage !== "canceled");
    const actualDepartures = valid.filter(trip => interval(trip.trip_start)).length;
    const actualReturns = valid.filter(trip => interval(trip.returned_at || trip.trip_end)).length;
    const forecast = report.forecast;
    const total = key => forecast.daily.reduce((sum, day) => sum + Number(day[key] || 0), 0);
    stats.departureError += Math.abs(total("departures") - actualDepartures);
    stats.returnError += Math.abs(total("returns") - actualReturns);
    stats.departureBias += total("departures") - actualDepartures;
    stats.returnBias += total("returns") - actualReturns;
    const committedDepartures = forecast.committedDepartures || [];
    stats.committedError += Math.abs(committedDepartures.length - actualDepartures);
    stats.weekdayError += Math.abs(forecast.daily.reduce((sum, day) => {
      const row = forecast.history.weekdays[day.weekday - 1];
      return sum + row.departures / (row.days || 1);
    }, 0) - actualDepartures);
    stats.exposureError += Math.abs(forecast.daily.reduce((sum, day) => {
      const row = forecast.history.weekdays[day.weekday - 1];
      return sum + (row.exposure ? row.bookings / row.exposure * day.available : row.departures / (row.days || 1));
    }, 0) - actualDepartures);
    const surge = forecast.surge.find(row => row.hours === 48);
    if (surge) {
      const committed = new Set(committedDepartures.map(item => item.tripId));
      const later = valid.filter(trip => {
        const time = new Date(trip.trip_start).getTime();
        return time >= start && time < start + 48 * 3600000 && !committed.has(trip.id) &&
          trip.booked_at && new Date(trip.booked_at).getTime() > start;
      }).length;
      if (valid.filter(trip => interval(trip.trip_start)).every(trip => trip.booked_at)) {
        stats.surgeBrier += (surge.thresholds[2] - Number(later >= 3)) ** 2;
        stats.surgeCount++;
      }
    }
    for (const day of forecast.daily) {
      const actualRows = labor.filter(row => interval(row.worked_at) && dateKey(new Date(row.worked_at).getTime()) === day.date);
      if (!actualRows.length) continue;
      const measured = actualRows.reduce((sum, row) => sum + row.minutes, 0) / 60;
      stats.measuredDays++;
      stats.measuredError += Math.abs(day.expected - measured);
      stats.measuredBias += day.expected - measured;
      stats.coverage += Number(measured <= day.percentiles[90]);
      stats.capacityAccuracy += Number((day.over >= 0.5) === (measured > day.capacity));
    }
    result.set(report.horizon, stats);
  }
  const saved = [...result].map(([horizon, value]) => {
    const perForecast = ["departureError", "returnError", "departureBias", "returnBias", "committedError", "weekdayError", "exposureError"];
    const perMeasuredDay = ["measuredError", "measuredBias", "coverage", "capacityAccuracy"];
    return { horizon, count: value.count, measuredDays: value.measuredDays,
      ...Object.fromEntries(perForecast.map(key => [key, value[key] / value.count])),
      ...Object.fromEntries(perMeasuredDay.map(key => [key, value.measuredDays ? value[key] / value.measuredDays : null])),
      surgeBrier: value.surgeCount ? value.surgeBrier / value.surgeCount : null };
  });
  if (!running.has("accuracy")) {
    if (running.size >= 2) throw invalid("Forecast workers are busy. Try again shortly.", 503);
    const work = inputs(db, now).then(input => calculate(input, { backtest: true })).finally(() => running.delete("accuracy"));
    running.set("accuracy", work);
  }
  const backtest = await running.get("accuracy");
  return { saved, backtest };
}

module.exports = { ensureSchema, settings, tripVehicleJoin, getForecast, getMetadata, saveSettings, recordLabor, compareScenario, briefing, accuracy };
