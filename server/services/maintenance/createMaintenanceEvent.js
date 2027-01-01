// ------------------------------------------------------------
// server/services/maintenance/createMaintenanceEvent.js
// Service function to create a maintenance event — validated and persisted
// ------------------------------------------------------------

const pool = require("../../db");
const { DateTime } = require("luxon");
const {
  closeSatisfiedMaintenanceTasks,
} = require("./syncMaintenanceTasks");
const { estimateLaborHours, normalizeLaborHours } = require("./laborEstimates");
const {
  ensureMaintenanceRuntimeSchema,
} = require("./maintenanceRuntimeSchema");
const {
  ensureDefaultMaintenanceRulesForVehicle,
} = require("./ruleTemplates");

function getResolvableTaskTypesForRuleCode(ruleCode) {
  const normalized = String(ruleCode || "").trim().toLowerCase();

  if (normalized === "fluid_leak_check" || normalized === "leak_check") {
    return ["post_trip_fluid_leak_check", "post_trip_oil_level_check"];
  }

  if (
    normalized === "tire_pressure_check" ||
    normalized === "tire_pressure_inspection"
  ) {
    return ["post_trip_tire_pressure_check"];
  }

  if (normalized === "cleaning") {
    return ["post_trip_condition_review", "handoff_prep", "vehicle_prep"];
  }

  return [];
}

async function resolveRule(client, { ruleId, ruleCode, vin }) {
  if (ruleId) {
    const byId = await client.query(
      `
      SELECT id, rule_code, title
      FROM maintenance_rules
      WHERE id = $1
      LIMIT 1
      `,
      [ruleId]
    );

    if (!byId.rows.length) {
      const err = new Error(`Unknown maintenance rule id: ${ruleId}`);
      err.statusCode = 400;
      throw err;
    }

    return byId.rows[0];
  }

  if (!ruleCode) {
    const err = new Error("ruleId or ruleCode required");
    err.statusCode = 400;
    throw err;
  }

  const result = await client.query(
    `
    SELECT id, rule_code, title
    FROM maintenance_rules
    WHERE rule_code = $1
      AND vehicle_vin = $2
    LIMIT 1
    `,
    [ruleCode, vin]
  );

  if (!result.rows.length) {
    const err = new Error(`Unknown maintenance rule: ${ruleCode}`);
    err.statusCode = 400;
    throw err;
  }

  return result.rows[0];
}

async function ensureVehicleExists(client, vin) {
  const result = await client.query(
    `
    SELECT id, vin, current_odometer_miles
    FROM vehicles
    WHERE vin = $1
    LIMIT 1
    `,
    [vin]
  );

  if (!result.rows.length) {
    const err = new Error(`Vehicle not found: ${vin}`);
    err.statusCode = 404;
    throw err;
  }

  return result.rows[0];
}

function normalizePerformedAt(value) {
  if (!value) return new Date().toISOString();
  // datetime-local carries a wall clock without an offset. Resolve it in the
  // fleet's zone before writing UTC to the timestamp-without-zone columns.
  const wallTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value);
  const central = wallTime ? DateTime.fromISO(value, { zone: "America/Chicago" }) : null;
  const d = wallTime ? central.toJSDate() : new Date(value);
  if (wallTime && central.toFormat("yyyy-MM-dd'T'HH:mm") !== value.slice(0, 16)) {
    throw Object.assign(new Error("Enter a valid Central time for this date."), { statusCode: 400 });
  }
  if (Number.isNaN(d.getTime())) {
    const err = new Error("Invalid performedAt date");
    err.statusCode = 400;
    throw err;
  }

  const maxFutureMs = Date.now() + 7 * 24 * 60 * 60 * 1000;
  if (d.getTime() > maxFutureMs) {
    const err = new Error("performedAt cannot be more than 7 days in the future");
    err.statusCode = 400;
    throw err;
  }

  return d.toISOString();
}

function normalizeResult(value) {
  if (value == null || String(value).trim() === "") return null;
  const normalized = String(value).trim().toLowerCase();
  const allowed = new Set([
    "pass",
    "fail",
    "attention",
    "performed",
    "measured",
    "not_applicable",
  ]);
  if (!allowed.has(normalized)) {
    const err = new Error(`Invalid result value: ${normalized}`);
    err.statusCode = 400;
    throw err;
  }
  return normalized;
}

function normalizeOdometerMiles(value, { allowMissing = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (allowMissing) return null;

    const err = new Error("Odometer is required for maintenance entries");
    err.statusCode = 400;
    throw err;
  }

  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    const err = new Error("Invalid odometerMiles value");
    err.statusCode = 400;
    throw err;
  }
  return Math.round(num);
}

function normalizeData(value) {
  if (value === undefined || value === null || value === "") return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    const err = new Error("data must be a JSON object");
    err.statusCode = 400;
    throw err;
  }
  return value;
}

function normalizeOptionalMoney(value, fieldName) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    const err = new Error(`Invalid ${fieldName} value`);
    err.statusCode = 400;
    throw err;
  }
  return Math.round(num * 100) / 100;
}

function normalizeOptionalId(value, fieldName) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    const err = new Error(`Invalid ${fieldName} value`);
    err.statusCode = 400;
    throw err;
  }
  return num;
}

function normalizeEventStatus(value) {
  if (value == null || String(value).trim() === "") return "completed";
  const normalized = String(value).trim().toLowerCase();
  const allowed = new Set(["completed", "scheduled", "void", "needs_review"]);
  if (!allowed.has(normalized)) {
    const err = new Error(`Invalid maintenance event status: ${normalized}`);
    err.statusCode = 400;
    throw err;
  }
  return normalized;
}

async function recordVehicleOdometer(client, vehicle, odometerMiles, recordedAt, context = {}) {
  if (odometerMiles == null) return;

  await client.query(
    `
      UPDATE vehicles
      SET
        current_odometer_miles = CASE
          WHEN current_odometer_miles IS NULL THEN $2
          WHEN $2 >= current_odometer_miles THEN $2
          ELSE current_odometer_miles
        END,
        updated_at = NOW()
      WHERE vin = $1
    `,
    [vehicle.vin, odometerMiles]
  );

  await client.query(
    `
      INSERT INTO vehicle_odometer_history (
        vehicle_id,
        odometer_miles,
        recorded_at,
        source,
        trip_id,
        reservation_id,
        note,
        is_correction
      )
      VALUES ($1, $2, $3::timestamp, 'maintenance_event', $4, $5, $6, false)
    `,
    [
      vehicle.id,
      odometerMiles,
      recordedAt,
      context.tripId ?? null,
      context.reservationId ?? null,
      context.note ?? null,
    ]
  );
}

async function createMaintenanceEvent({
  vin,
  ruleId,
  ruleCode,
  performedAt,
  odometerMiles,
  result,
  notes,
  data,
  performedBy,
  source,
  estimatedLaborHours,
  actualLaborHours,
  vendor,
  cost,
  expenseId,
  tripId,
  reservationId,
  status,
  allowMissingOdometer = false,
}) {
  if (!vin) {
    const err = new Error("VIN required");
    err.statusCode = 400;
    throw err;
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await ensureMaintenanceRuntimeSchema(client);

    const vehicle = await ensureVehicleExists(client, vin);
    await ensureDefaultMaintenanceRulesForVehicle(client, vin);
    const rule = await resolveRule(client, { ruleId, ruleCode, vin });
    const performedTimestamp = normalizePerformedAt(performedAt);
    const odo = normalizeOdometerMiles(odometerMiles, {
      allowMissing: allowMissingOdometer,
    });
    const normalizedResult = normalizeResult(result);
    const normalizedData = normalizeData(data);
    const estimatedLabor =
      normalizeLaborHours(estimatedLaborHours) ??
      estimateLaborHours({
        ruleCode: rule.rule_code,
        title: rule.title,
        taskType: rule.rule_code,
      });
    const actualLabor = normalizeLaborHours(actualLaborHours);

    const finalSource =
      source == null || String(source).trim() === "" ? "manual" : String(source).trim();

    const finalPerformedBy =
      performedBy == null || String(performedBy).trim() === ""
        ? null
        : String(performedBy).trim();
    const finalVendor =
      vendor == null || String(vendor).trim() === "" ? null : String(vendor).trim();
    const finalCost = normalizeOptionalMoney(cost, "cost");
    const finalExpenseId = normalizeOptionalId(expenseId, "expenseId");
    const finalTripId = normalizeOptionalId(tripId, "tripId");
    const finalReservationId = normalizeOptionalId(reservationId, "reservationId");
    const finalStatus = normalizeEventStatus(status);
    const dataWithLinks = {
      ...normalizedData,
      performed_time_recorded: !performedAt || !/^\d{4}-\d{2}-\d{2}$/.test(performedAt),
      ...(finalTripId != null ? { tripId: finalTripId } : {}),
      ...(finalReservationId != null ? { reservationId: finalReservationId } : {}),
    };

    const insert = await client.query(
      `
      INSERT INTO maintenance_events (
        vehicle_vin,
        rule_id,
        title,
        event_type,
        performed_at,
        odometer_miles,
        result,
        notes,
        data,
        performed_by,
        source,
        estimated_labor_hours,
        actual_labor_hours,
        vendor,
        cost,
        expense_id,
        status,
        created_at,
        updated_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        $5,
        $6,
        $7,
        $8,
        $9,
        $10,
        $11,
        $12,
        $13,
        $14,
        $15,
        $16,
        $17,
        NOW(),
        NOW()
      )
      RETURNING
        id,
        vehicle_vin,
        rule_id,
        title,
        event_type,
        performed_at,
        odometer_miles,
        result,
        notes,
        data,
        performed_by,
        source,
        estimated_labor_hours,
        actual_labor_hours,
        vendor,
        cost,
        expense_id,
        status,
        created_at,
        updated_at
      `,
      [
        vin,
        rule.id,
        rule.title,
        rule.rule_code,
        performedTimestamp,
        odo,
        normalizedResult,
        notes ?? null,
        dataWithLinks,
        finalPerformedBy,
        finalSource,
        estimatedLabor,
        actualLabor,
        finalVendor,
        finalCost,
        finalExpenseId,
        finalStatus,
      ]
    );

    await recordVehicleOdometer(client, vehicle, odo, performedTimestamp, {
      tripId: finalTripId,
      reservationId: finalReservationId,
      note: notes ?? null,
    });

    const resolvableTaskTypes = getResolvableTaskTypesForRuleCode(rule.rule_code);

    const taskCloseResult = await client.query(
      `
      UPDATE maintenance_tasks
      SET
        status = 'resolved',
        updated_at = NOW()
      WHERE vehicle_vin = $1
        AND status IN ('open', 'scheduled', 'in_progress', 'deferred')
        AND (
          rule_id = $2
          OR trigger_context->>'ruleCode' = $3
          OR task_type = ANY($4::text[])
        )
      `,
      [vin, rule.id, rule.rule_code, resolvableTaskTypes]
    );

    const syncResult = await closeSatisfiedMaintenanceTasks(client, vin);

    await client.query("COMMIT");

    return {
      ...insert.rows[0],
      closed_task_count:
        Number(taskCloseResult.rowCount || 0) +
        Number(syncResult.closedRuleTaskCount || 0) +
        Number(syncResult.closedObjectiveTaskCount || 0),
      vehicle_current_odometer_miles: Math.max(
        Number(vehicle.current_odometer_miles || 0),
        Number(odo || 0)
      ),
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  createMaintenanceEvent,
  normalizePerformedAt,
};
