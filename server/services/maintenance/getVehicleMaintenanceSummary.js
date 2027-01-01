// --------------------------------------------------------------
// /server/services/maintenance/getVehicleMaintenanceSummary.js
// Service to get a comprehensive maintenance summary for a vehicle, including:
// - Current maintenance rule statuses based on intervals and last results
// - Open maintenance tasks with priority counts  
// - Guest-visible condition notes
// This is used to power the vehicle maintenance summary view and related components.
// -------------------------------------------------------------- 


const pool = require("../../db");

// A summary must not occupy most of the pool, or queue overlapping commands
// when its caller supplies a transaction client.
async function runQueriesSequentially(queries) {
  const results = [];
  for (const query of queries) results.push(await query());
  return results;
}

const batteryHealthReads = new Map();
const BATTERY_HEALTH_CACHE_MS = 60000;
async function getSharedBatteryVoltageHealth(client, vin) {
  // Transaction clients must always read their own database state.
  if (client !== pool) return getBatteryVoltageHealth(client, vin);
  const key = String(vin).toLowerCase();
  const existing = batteryHealthReads.get(key);
  if (existing && (existing.pending || Date.now() < existing.expiresAt)) return existing.promise;
  const entry = { pending: true, expiresAt: 0, promise: null };
  entry.promise = getBatteryVoltageHealth(client, vin).then(result => {
    entry.pending = false;
    entry.expiresAt = Date.now() + BATTERY_HEALTH_CACHE_MS;
    return result;
  }, error => {
    batteryHealthReads.delete(key);
    throw error;
  });
  batteryHealthReads.set(key, entry);
  return entry.promise;
}
const {
  ensureDefaultMaintenanceRulesForVehicle,
} = require("./ruleTemplates");
const {
  ACTIVE_TASK_STATUSES,
  cancelDuplicateRuleTasks,
  closeSatisfiedMaintenanceTasks,
} = require("./syncMaintenanceTasks");
const { ensureVehicleAliasesTable } = require("../vehicles/vehicleAliases");
const {
  refreshVehicleOdometerRollups,
} = require("../vehicles/odometerRollupService");
const {
  ensureMaintenanceRuntimeSchema,
} = require("./maintenanceRuntimeSchema");

function toIntOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num) : null;
}

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function roundVoltage(value) {
  const num = toNumberOrNull(value);
  return num == null ? null : Number(num.toFixed(2));
}

function formatVoltage(value) {
  const num = roundVoltage(value);
  return num == null ? "unknown" : `${num.toFixed(2)}v`;
}

function addDays(dateValue, days) {
  if (!dateValue || !Number.isFinite(days)) return null;
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return null;
  d.setDate(d.getDate() + days);
  return d;
}

const BATTERY_LOW_VOLTAGE_THRESHOLD = 11.9;
const BATTERY_LOW_VOLTAGE_QUIET_HOURS = 24;

function getHoursSince(dateValue, now = new Date()) {
  if (!dateValue) return null;
  const date = new Date(dateValue);
  if (Number.isNaN(date.getTime())) return null;
  return Math.max(0, (now.getTime() - date.getTime()) / 3600000);
}

async function getBatteryVoltageHealth(client, vin) {
  const { rows } = await client.query(
    `
      WITH raw_readings AS (
        SELECT
          battery_voltage::numeric AS voltage,
          COALESCE(
            battery_voltage_last_updated,
            vehicle_last_updated,
            captured_at
          ) AS recorded_at
        FROM vehicle_telemetry_snapshots
        WHERE vin IS NOT NULL
          AND vin <> ''
          AND LOWER(vin) = LOWER($1)
          AND battery_voltage IS NOT NULL
          AND battery_voltage BETWEEN 5 AND 16
          AND COALESCE(
            battery_voltage_last_updated,
            vehicle_last_updated,
            captured_at
          ) >= NOW() - INTERVAL '30 days'
      ),
      readings AS (
        SELECT
          voltage,
          recorded_at
        FROM raw_readings
        GROUP BY voltage, recorded_at
      ),
      latest AS (
        SELECT voltage, recorded_at
        FROM readings
        ORDER BY recorded_at DESC NULLS LAST
        LIMIT 1
      ),
      low AS (
        SELECT voltage, recorded_at
        FROM readings
        ORDER BY voltage ASC, recorded_at ASC
        LIMIT 1
      ),
      high AS (
        SELECT voltage, recorded_at
        FROM readings
        ORDER BY voltage DESC, recorded_at ASC
        LIMIT 1
      ),
      stats AS (
        SELECT
          COUNT(*)::integer AS sample_count,
          AVG(voltage)::numeric AS average_voltage,
          STDDEV_POP(voltage)::numeric AS stddev_voltage
        FROM readings
      )
      SELECT
        latest.voltage AS current_voltage,
        latest.recorded_at AS current_recorded_at,
        low.voltage AS low_voltage,
        low.recorded_at AS low_recorded_at,
        high.voltage AS high_voltage,
        high.recorded_at AS high_recorded_at,
        stats.sample_count,
        stats.average_voltage,
        stats.stddev_voltage
      FROM stats
      LEFT JOIN latest ON TRUE
      LEFT JOIN low ON TRUE
      LEFT JOIN high ON TRUE
    `,
    [vin]
  );

  const row = rows[0] || {};
  const currentVoltage = roundVoltage(row.current_voltage);
  const lowVoltage = roundVoltage(row.low_voltage);
  const highVoltage = roundVoltage(row.high_voltage);
  const averageVoltage = roundVoltage(row.average_voltage);
  const stddevVoltage = roundVoltage(row.stddev_voltage);
  const sampleCount = Number(row.sample_count || 0);
  const normMargin =
    sampleCount >= 5
      ? Math.max(0.35, Number(row.stddev_voltage || 0) * 2)
      : null;
  const lowerNorm =
    averageVoltage != null && normMargin != null
      ? roundVoltage(averageVoltage - normMargin)
      : null;
  const upperNorm =
    averageVoltage != null && normMargin != null
      ? roundVoltage(averageVoltage + normMargin)
      : null;

  let tone = "unknown";
  let status = "No voltage history";
  let needsInspection = false;
  let inspectionReason = null;
  const now = new Date();
  const lowVoltageAgeHours = getHoursSince(row.low_recorded_at, now);
  const currentLowVoltage =
    currentVoltage != null && currentVoltage < BATTERY_LOW_VOLTAGE_THRESHOLD;
  const recentLowVoltage =
    lowVoltage != null &&
    lowVoltage < BATTERY_LOW_VOLTAGE_THRESHOLD &&
    lowVoltageAgeHours != null &&
    lowVoltageAgeHours <= BATTERY_LOW_VOLTAGE_QUIET_HOURS;

  if (currentVoltage != null) {
    tone = "pass";
    status = "Voltage normal";

    if (currentLowVoltage || recentLowVoltage) {
      const alertVoltage = currentLowVoltage ? currentVoltage : lowVoltage;
      tone = "fail";
      status = `Voltage dropped to ${alertVoltage.toFixed(
        2
      )}v below ${BATTERY_LOW_VOLTAGE_THRESHOLD.toFixed(2)}v`;
      needsInspection = true;
      inspectionReason = "critical_low_voltage";
    } else if (lowVoltage != null && lowVoltage < BATTERY_LOW_VOLTAGE_THRESHOLD) {
      const quietHours =
        lowVoltageAgeHours == null ? "more than 24" : Math.round(lowVoltageAgeHours);
      status = `Voltage recovered; last low reading was ${quietHours}h ago`;
    }

    if (
      !needsInspection &&
      lowerNorm != null &&
      currentVoltage < lowerNorm
    ) {
      tone = "attention";
      status = `Current voltage is below 30-day norm floor (${lowerNorm.toFixed(2)}v)`;
      needsInspection = true;
      inspectionReason = "below_30_day_norm";
    }
  }

  return {
    currentVoltage,
    currentRecordedAt: row.current_recorded_at || null,
    lowVoltage,
    lowRecordedAt: row.low_recorded_at || null,
    lowVoltageAgeHours:
      lowVoltageAgeHours == null ? null : Number(lowVoltageAgeHours.toFixed(1)),
    lowVoltageQuietHours: BATTERY_LOW_VOLTAGE_QUIET_HOURS,
    highVoltage,
    highRecordedAt: row.high_recorded_at || null,
    averageVoltage,
    stddevVoltage,
    sampleCount,
    lowerNorm,
    upperNorm,
    normMargin: normMargin == null ? null : roundVoltage(normMargin),
    tone,
    status,
    needsInspection,
    inspectionReason,
  };
}

async function ensureBatteryVoltageInspectionTask(client, vin, batteryHealth) {
  if (batteryHealth?.currentVoltage == null) return null;
  const batteryRuleResult = await client.query(
    `
      SELECT id
      FROM maintenance_rules
      WHERE vehicle_vin = $1
        AND rule_code = 'battery_test'
        AND is_active = TRUE
      LIMIT 1
    `,
    [vin]
  );
  const batteryRuleId = batteryRuleResult.rows[0]?.id || null;

  if (!batteryHealth?.needsInspection) {
    await client.query(
      `
        UPDATE maintenance_tasks
        SET
          status = CASE WHEN status = ANY($2::text[]) THEN 'resolved' ELSE status END,
          trigger_context = COALESCE(trigger_context, '{}'::jsonb) || jsonb_build_object(
            'voltageRecoveredAt', NOW(),
            'voltageOutcomeAt', CASE WHEN status = ANY($2::text[]) THEN NOW() ELSE updated_at END
          ),
          updated_at = NOW()
        WHERE vehicle_vin = $1
          AND task_type = 'battery_voltage_inspection'
          AND source = 'system'
          AND NOT (COALESCE(trigger_context, '{}'::jsonb) ? 'voltageRecoveredAt')
          AND (status = ANY($2::text[]) OR id = (
            SELECT id FROM maintenance_tasks
            WHERE vehicle_vin = $1 AND task_type = 'battery_voltage_inspection' AND source = 'system'
            ORDER BY id DESC LIMIT 1
          ))
      `,
      [vin, ACTIVE_TASK_STATUSES]
    );
    return null;
  }

  const priority = batteryHealth.tone === "fail" ? "urgent" : "high";
  const description = [
    `${batteryHealth.status}.`,
    `Current ${formatVoltage(batteryHealth.currentVoltage)}.`,
    `30-day low ${formatVoltage(batteryHealth.lowVoltage)}.`,
    `30-day high ${formatVoltage(batteryHealth.highVoltage)}.`,
  ].join(" ");

  const existing = await client.query(
    `
      SELECT id, status, trigger_context->>'voltageRecoveredAt' AS recovered_at
      FROM maintenance_tasks
      WHERE vehicle_vin = $1
        AND task_type = 'battery_voltage_inspection'
        AND source = 'system'
      ORDER BY (status = ANY($2::text[])) DESC, id DESC
      LIMIT 1
    `,
    [vin, ACTIVE_TASK_STATUSES]
  );

  const previous = existing.rows[0];
  const previousIsActive = previous && ACTIVE_TASK_STATUSES.includes(previous.status);
  if (previous && (!previous.recovered_at || previousIsActive)) {
    if (!previousIsActive) return previous;
    await client.query(
      `
        UPDATE maintenance_tasks
        SET
          description = $2,
          priority = $3,
          blocks_rental = $4,
          needs_review = true,
          rule_id = COALESCE(rule_id, $5),
          trigger_context = (COALESCE(trigger_context, '{}'::jsonb) - 'voltageRecoveredAt' - 'voltageOutcomeAt') || $6::jsonb,
          updated_at = NOW()
        WHERE id = $1 AND status = ANY($7::text[])
      `,
      [
        existing.rows[0].id,
        description,
        priority,
        batteryHealth.tone === "fail",
        batteryRuleId,
        JSON.stringify({
          createdFrom: "battery_voltage_health",
          ruleCode: "battery_test",
          reason: batteryHealth.inspectionReason,
          batteryHealth,
        }),
        ACTIVE_TASK_STATUSES,
      ]
    );
    await client.query(
      `UPDATE maintenance_tasks
       SET status = 'canceled',
           trigger_context = COALESCE(trigger_context, '{}'::jsonb) || '{"duplicateVoltageInspection":true}'::jsonb
       WHERE vehicle_vin = $1 AND task_type = 'battery_voltage_inspection' AND source = 'system'
         AND status = ANY($2::text[]) AND id < $3`,
      [vin, ACTIVE_TASK_STATUSES, previous.id]
    );
    return previous;
  }

  const sourceKey = `battery_voltage_inspection:${vin}:episode:${previous?.id ?? "first"}`;

  const result = await client.query(
    `
      INSERT INTO maintenance_tasks (
        vehicle_vin,
        rule_id,
        task_type,
        title,
        description,
        priority,
        status,
        blocks_rental,
        blocks_guest_export,
        needs_review,
        source,
        source_key,
        trigger_type,
        trigger_context
      )
      VALUES (
        $1,
        $6,
        'battery_voltage_inspection',
        'Battery inspection',
        $2,
        $3,
        'open',
        $4,
        false,
        true,
        'system',
        $5,
        'telemetry_battery_voltage',
        $7::jsonb
      )
      ON CONFLICT (source_key) DO NOTHING
      RETURNING id
    `,
    [
      vin,
      description,
      priority,
      batteryHealth.tone === "fail",
      sourceKey,
      batteryRuleId,
      JSON.stringify({
        createdFrom: "battery_voltage_health",
        ruleCode: "battery_test",
        reason: batteryHealth.inspectionReason,
        batteryHealth,
      }),
    ]
  );

  return result.rows[0] || null;
}

function subtractDays(dateValue, days) {
  if (!dateValue || !Number.isFinite(days)) return null;
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return null;
  d.setDate(d.getDate() - days);
  return d;
}

function parseDotCode(dotCode) {
  if (!dotCode || !/^\d{4}$/.test(String(dotCode))) return null;

  const value = String(dotCode);
  const week = Number(value.slice(0, 2));
  const yearSuffix = Number(value.slice(2, 4));

  if (week < 1 || week > 53) return null;

  return {
    week,
    year: 2000 + yearSuffix,
  };
}

function isoWeekStartDate(year, week) {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const mondayWeek1 = new Date(jan4);
  mondayWeek1.setUTCDate(jan4.getUTCDate() - jan4Day + 1);

  const target = new Date(mondayWeek1);
  target.setUTCDate(mondayWeek1.getUTCDate() + (week - 1) * 7);

  return target;
}

function diffYears(fromDate, toDate) {
  const ms = toDate.getTime() - fromDate.getTime();
  return ms / (365.25 * 24 * 60 * 60 * 1000);
}

function getRuleStatus({ rule, currentOdometerMiles, now = new Date() }) {
  switch (rule.rule_code) {
    case "tire_age_review":
      return getTireAgeReviewStatus({ rule, currentOdometerMiles, now });

    case "cleaning":
      return getCleaningStatus({ rule, currentOdometerMiles, now });

    default:
      return getDefaultRuleStatus({ rule, currentOdometerMiles, now });
  }
}

function getDefaultRuleStatus({ rule, currentOdometerMiles, now = new Date() }) {
  const intervalMiles = toIntOrNull(rule.interval_miles);
  const intervalDays = toIntOrNull(rule.interval_days);
  const dueSoonMiles = toIntOrNull(rule.due_soon_miles) ?? 0;
  const dueSoonDays = toIntOrNull(rule.due_soon_days) ?? 0;

  const lastOdometerMiles = toIntOrNull(rule.last_odometer_miles);
  const lastPerformedAt = rule.last_performed_at
    ? new Date(rule.last_performed_at)
    : null;

  let mileageStatus = "ok";
  let dateStatus = "ok";

  let nextDueMiles = null;
  let nextDueDate = null;

  if (intervalMiles) {
    if (lastOdometerMiles === null || currentOdometerMiles === null) {
      mileageStatus = "unknown";
    } else {
      nextDueMiles = lastOdometerMiles + intervalMiles;

      if (currentOdometerMiles >= nextDueMiles) {
        mileageStatus = "overdue";
      } else if (currentOdometerMiles >= nextDueMiles - dueSoonMiles) {
        mileageStatus = "due_soon";
      }
    }
  }

  if (intervalDays) {
    if (!lastPerformedAt || Number.isNaN(lastPerformedAt.getTime())) {
      dateStatus = "unknown";
    } else {
      nextDueDate = addDays(lastPerformedAt, intervalDays);
      const dueSoonDate = subtractDays(nextDueDate, dueSoonDays);

      if (now >= nextDueDate) {
        dateStatus = "overdue";
      } else if (now >= dueSoonDate) {
        dateStatus = "due_soon";
      }
    }
  }

  const statuses = [mileageStatus, dateStatus];
  let status = "ok";

  if (statuses.includes("overdue")) {
    status = "overdue";
  } else if (statuses.includes("due_soon")) {
    status = "due_soon";
  } else if (statuses.includes("unknown")) {
    status = "unknown";
  }

  if (
    rule.requires_pass_result &&
    (rule.last_result === "fail" || rule.last_result === "attention")
  ) {
    status = "overdue";
  }

  return {
    ruleId: rule.id,
    ruleCode: rule.rule_code,
    title: rule.title,
    category: rule.category,
    status,
    lastEvent: rule.last_event_id
      ? {
          id: rule.last_event_id,
          performedAt: rule.last_performed_at,
          timeRecorded: rule.last_data?.performed_time_recorded === true,
          odometerMiles: lastOdometerMiles,
          result: rule.last_result,
          notes: rule.last_notes || null,
          data: rule.last_data || {},
        }
      : null,
    nextDueMiles,
    nextDueDate: nextDueDate ? nextDueDate.toISOString() : null,
    blocksRentalWhenOverdue: Boolean(rule.blocks_rental_when_overdue),
    blocksGuestExportWhenOverdue: Boolean(
      rule.blocks_guest_export_when_overdue
    ),
    requiresPassResult: Boolean(rule.requires_pass_result),
  };
}

function getTireAgeReviewStatus({ rule, currentOdometerMiles, now = new Date() }) {
  const base = getDefaultRuleStatus({ rule, currentOdometerMiles, now });

  const data = rule.last_data || {};
  const dotCode = data.dot_code || null;
  const installDate = data.install_date || null;
  const treadDepth32nds =
    data.tread_depth_32nds === undefined || data.tread_depth_32nds === null || data.tread_depth_32nds === ""
      ? null
      : Number(data.tread_depth_32nds);

  const cfg = rule.rule_config || {};
  const attentionAgeYears = Number(cfg.attention_age_years || 5);
  const failAgeYears = Number(cfg.fail_age_years || 7);

  let manufacturedAt = null;
  let tireAgeYears = null;
  let ageStatus = "unknown";

  const parsed = parseDotCode(dotCode);
  if (parsed) {
    const manufacturedDate = isoWeekStartDate(parsed.year, parsed.week);
    manufacturedAt = manufacturedDate.toISOString();
    tireAgeYears = diffYears(manufacturedDate, now);

    if (tireAgeYears >= failAgeYears) {
      ageStatus = "overdue";
    } else if (tireAgeYears >= attentionAgeYears) {
      ageStatus = "due_soon";
    } else {
      ageStatus = "ok";
    }
  }

  let status = base.status;
  if (ageStatus === "overdue") {
    status = "overdue";
  } else if (ageStatus === "due_soon" && status !== "overdue") {
    status = "due_soon";
  } else if (status === "ok" && ageStatus === "unknown") {
    status = "unknown";
  }

  return {
    ...base,
    status,
    tireAge: {
      dotCode,
      installDate,
      treadDepth32nds,
      manufacturedAt,
      tireAgeYears: tireAgeYears != null ? Number(tireAgeYears.toFixed(2)) : null,
      attentionAgeYears,
      failAgeYears,
    },
  };
}

function getCleaningStatus({ rule, currentOdometerMiles, now = new Date() }) {
  const base = getDefaultRuleStatus({ rule, currentOdometerMiles, now });
  const data = rule.last_data || {};

  return {
    ...base,
    status: base.lastEvent ? "ok" : "unknown",
    cleaning: {
      interiorCleanedAt: data.interior_cleaned_at || null,
      exteriorCleanedAt: data.exterior_cleaned_at || null,
    },
  };
}

function buildPriorityCounts(tasks) {
  return tasks.reduce(
    (acc, task) => {
      if (acc[task.priority] !== undefined) {
        acc[task.priority] += 1;
      }
      return acc;
    },
    { urgent: 0, high: 0, medium: 0, low: 0 }
  );
}

async function getVehicleMaintenanceSummary(
  clientOrVin,
  maybeVin = null,
  options = {}
) {
  const client = maybeVin ? clientOrVin : pool;
  const selector = String(maybeVin || clientOrVin || "").trim();
  const normalizedSelector = selector.toLowerCase();
  const readOnly = options.readOnly === true;
  const refreshOdometerRollup = !readOnly && options.refreshOdometerRollup !== false;

  if (!readOnly) {
    await ensureVehicleAliasesTable(client);
    await ensureMaintenanceRuntimeSchema(client);
  }

  const vehicleResult = await client.query(
    `
      SELECT
        v.id,
        v.vin,
        v.nickname,
        v.year,
        v.make,
        v.model,
        v.turo_vehicle_id,
        v.bouncie_vehicle_id,
        v.rockauto_url,
        v.lockbox_pin,
        COALESCE(v.lockbox_pin_public, true) AS lockbox_pin_public,
        v.battery_installed_at,
        v.current_odometer_miles,
        latest_maintenance_odometer.odometer_miles AS latest_maintenance_odometer_miles,
        odometer_rollup.odometer_miles AS rollup_odometer_miles,
        odometer_rollup.source AS rollup_odometer_source,
        odometer_rollup.source_trip_id AS rollup_source_trip_id,
        odometer_rollup.source_reservation_id AS rollup_source_reservation_id,
        odometer_rollup.source_trip_start AS rollup_source_trip_start,
        odometer_rollup.estimated_trip_miles AS rollup_estimated_trip_miles,
        odometer_rollup.calculated_at AS rollup_calculated_at,
        onboarding_trip.starting_odometer AS onboarding_odometer_miles,
        turo_mileage.total_turo_miles,
        turo_mileage.counted_turo_mileage_trips,
        v.is_active
      FROM vehicles v
      LEFT JOIN LATERAL (
        SELECT me.odometer_miles
        FROM maintenance_events me
        WHERE me.vehicle_vin = v.vin
          AND me.odometer_miles IS NOT NULL
        ORDER BY me.performed_at DESC, me.id DESC
        LIMIT 1
      ) latest_maintenance_odometer ON TRUE
      LEFT JOIN vehicle_odometer_rollups odometer_rollup
        ON odometer_rollup.vehicle_id = v.id
      LEFT JOIN LATERAL (
        SELECT t.starting_odometer
        FROM trips t
        WHERE t.starting_odometer IS NOT NULL
          AND (
            (
              v.turo_vehicle_id IS NOT NULL
              AND t.turo_vehicle_id IS NOT NULL
              AND t.turo_vehicle_id::text = v.turo_vehicle_id::text
            )
            OR lower(trim(COALESCE(t.vehicle_name, ''))) = lower(trim(COALESCE(v.nickname, '')))
            OR EXISTS (
              SELECT 1
              FROM vehicle_aliases va_trip
              WHERE va_trip.vehicle_id = v.id
                AND va_trip.active = true
                AND lower(trim(va_trip.alias)) = lower(trim(COALESCE(t.vehicle_name, '')))
            )
          )
          AND (
            t.canceled_at IS NULL
            OR COALESCE(t.amount, 0) > 0
          )
        ORDER BY t.trip_start ASC NULLS LAST, t.id ASC
        LIMIT 1
      ) onboarding_trip ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(
            SUM(
              CASE
                WHEN t.starting_odometer IS NOT NULL
                 AND t.ending_odometer IS NOT NULL
                 AND t.ending_odometer >= t.starting_odometer
                THEN t.ending_odometer - t.starting_odometer
                ELSE 0
              END
            ),
            0
          ) AS total_turo_miles,
          COUNT(*) FILTER (
            WHERE t.starting_odometer IS NOT NULL
              AND t.ending_odometer IS NOT NULL
              AND t.ending_odometer >= t.starting_odometer
          )::int AS counted_turo_mileage_trips
        FROM trips t
        WHERE (
            (
              v.turo_vehicle_id IS NOT NULL
              AND t.turo_vehicle_id IS NOT NULL
              AND t.turo_vehicle_id::text = v.turo_vehicle_id::text
            )
            OR lower(trim(COALESCE(t.vehicle_name, ''))) = lower(trim(COALESCE(v.nickname, '')))
            OR EXISTS (
              SELECT 1
              FROM vehicle_aliases va_trip
              WHERE va_trip.vehicle_id = v.id
                AND va_trip.active = true
                AND lower(trim(va_trip.alias)) = lower(trim(COALESCE(t.vehicle_name, '')))
            )
          )
          AND (
            t.canceled_at IS NULL
            OR COALESCE(t.amount, 0) > 0
          )
      ) turo_mileage ON TRUE
      WHERE lower(trim(v.vin)) = $1
         OR lower(trim(v.nickname)) = $1
         OR lower(trim(COALESCE(v.license_plate, ''))) = $1
         OR EXISTS (
           SELECT 1
           FROM vehicle_aliases va
           WHERE va.vehicle_id = v.id
             AND va.active = true
             AND lower(trim(va.alias)) = $1
         )
      LIMIT 1
    `,
    [normalizedSelector]
  );

  const vehicle = vehicleResult.rows[0];

  if (!vehicle) {
    const err = new Error(`Vehicle not found for selector ${selector}`);
    err.statusCode = 404;
    throw err;
  }

  const vin = vehicle.vin;

  if (refreshOdometerRollup) {
    await refreshVehicleOdometerRollups({ client, vehicleVin: vin });

    const refreshedRollupResult = await client.query(
      `
        SELECT
          odometer_miles AS rollup_odometer_miles,
          source AS rollup_odometer_source,
          source_trip_id AS rollup_source_trip_id,
          source_reservation_id AS rollup_source_reservation_id,
          source_trip_start AS rollup_source_trip_start,
          estimated_trip_miles AS rollup_estimated_trip_miles,
          calculated_at AS rollup_calculated_at
        FROM vehicle_odometer_rollups
        WHERE vehicle_id = $1
        LIMIT 1
      `,
      [vehicle.id]
    );

    if (refreshedRollupResult.rows[0]) {
      Object.assign(vehicle, refreshedRollupResult.rows[0]);
    }
  }

  if (!readOnly) await ensureDefaultMaintenanceRulesForVehicle(client, vehicle.vin);

  const rulesResult = await client.query(
    `
        SELECT
          r.id,
          r.vehicle_vin,
          r.rule_code,
          r.title,
          r.description,
          r.category,
          r.interval_miles,
          r.interval_days,
          r.due_soon_miles,
          r.due_soon_days,
          r.blocks_rental_when_overdue,
          r.blocks_guest_export_when_overdue,
          r.requires_pass_result,
          r.is_active,
          r.rule_config,

          e.id AS last_event_id,
          e.performed_at AT TIME ZONE 'UTC' AS last_performed_at,
          e.odometer_miles AS last_odometer_miles,
          e.result AS last_result,
          e.notes AS last_notes,
          e.data AS last_data
        FROM maintenance_rules r
        LEFT JOIN LATERAL (
          SELECT
            me.id,
            me.performed_at,
            me.odometer_miles,
            me.result,
            me.notes,
            me.data
          FROM maintenance_events me
          LEFT JOIN maintenance_rules event_rule
            ON event_rule.id = me.rule_id
          WHERE me.rule_id = r.id
             OR (
              me.vehicle_vin = r.vehicle_vin
              AND COALESCE(event_rule.rule_code, me.event_type) = r.rule_code
            )
          ORDER BY
            CASE
              WHEN me.performed_at > NOW() + INTERVAL '7 days' THEN 1
              ELSE 0
            END,
            me.performed_at::date DESC,
            me.odometer_miles DESC NULLS LAST,
            CASE
              WHEN me.result = ANY(ARRAY['pass', 'performed', 'measured', 'not_applicable']) THEN 0
              ELSE 1
            END,
            me.performed_at DESC,
            me.id DESC
          LIMIT 1
        ) e ON TRUE
        WHERE r.vehicle_vin = $1
          AND r.is_active = TRUE
        ORDER BY r.category, r.title
      `,
    [vin]
  );

  const vehicleOdometerMiles = toIntOrNull(vehicle.current_odometer_miles);
  const maintenanceOdometerMiles = toIntOrNull(
    vehicle.latest_maintenance_odometer_miles
  );
  const rollupOdometerMiles = toIntOrNull(vehicle.rollup_odometer_miles);
  const odometerCandidates = [
    { miles: vehicleOdometerMiles, source: "vehicle" },
    { miles: maintenanceOdometerMiles, source: "maintenance" },
  ].filter((candidate) => candidate.miles != null);
  const currentOdometerCandidate =
    rollupOdometerMiles != null
      ? { miles: rollupOdometerMiles, source: vehicle.rollup_odometer_source || "rollup" }
      : odometerCandidates.length > 0
      ? odometerCandidates.reduce((best, candidate) =>
          candidate.miles > best.miles ? candidate : best
        )
      : null;
  const currentOdometerMiles = currentOdometerCandidate?.miles ?? null;
  const currentOdometerSource = currentOdometerCandidate?.source ?? null;
  const estimatedTripOdometerMiles =
    vehicle.rollup_odometer_source === "active_trip_estimate"
      ? rollupOdometerMiles
      : null;
  const onboardingOdometerMiles = toIntOrNull(vehicle.onboarding_odometer_miles);
  const totalTuroMiles =
    vehicle.total_turo_miles == null ? null : Number(vehicle.total_turo_miles);
  const countedTuroMileageTrips =
    vehicle.counted_turo_mileage_trips == null
      ? 0
      : Number(vehicle.counted_turo_mileage_trips);

  const ruleStatuses = rulesResult.rows.map((rule) =>
    getRuleStatus({
      rule,
      currentOdometerMiles,
    })
  );
  const batteryVoltageHealth = await getSharedBatteryVoltageHealth(client, vin);
  if (!readOnly) {
    await ensureBatteryVoltageInspectionTask(client, vin, batteryVoltageHealth);
    await closeSatisfiedMaintenanceTasks(client, vin, { ruleStatuses });
    await cancelDuplicateRuleTasks(client, vin);
  }

  const [
    tasksResult,
    taskHistoryResult,
    notesResult,
    historyResult,
    odometerHistoryResult,
  ] = await runQueriesSequentially([
    () => client.query(
      `
        SELECT
          id,
          vehicle_vin,
          rule_id,
          related_trip_id,
          task_type,
          title,
          description,
          priority,
          status,
          blocks_rental,
          blocks_guest_export,
          needs_review,
          source,
          trigger_type,
          trigger_context,
          source_key,
          estimated_labor_hours,
          actual_labor_hours,
          created_at,
          updated_at
        FROM maintenance_tasks
        WHERE vehicle_vin = $1
          AND status = ANY($2::text[])
        ORDER BY
          CASE priority
            WHEN 'urgent' THEN 1
            WHEN 'high' THEN 2
            WHEN 'medium' THEN 3
            WHEN 'low' THEN 4
            ELSE 5
          END,
          created_at ASC
      `,
      [vin, ACTIVE_TASK_STATUSES]
    ),
    () => client.query(
      `
        SELECT
          id,
          vehicle_vin,
          rule_id,
          related_trip_id,
          task_type,
          title,
          description,
          priority,
          status,
          blocks_rental,
          blocks_guest_export,
          needs_review,
          source,
          trigger_type,
          trigger_context,
          source_key,
          estimated_labor_hours,
          actual_labor_hours,
          created_at,
          history_at AS updated_at
        FROM (
          SELECT visible_history.*,
            ROW_NUMBER() OVER (
              PARTITION BY COALESCE(NULLIF(task_type, ''), 'custom'),
                CASE WHEN task_type IS NULL OR task_type IN ('', 'manual', 'manual_todo', 'custom', 'todo')
                  THEN LOWER(TRIM(COALESCE(title, 'Maintenance task'))) ELSE '' END
              ORDER BY history_at DESC, id DESC
            ) AS history_rank
          FROM (
            SELECT DISTINCT ON (history_key) *, COALESCE(
              (trigger_context->>'voltageOutcomeAt')::timestamptz, updated_at
            ) AS history_at,
              CASE WHEN task_type = 'battery_voltage_inspection' AND source = 'system'
                  AND COALESCE(source_key, '') NOT LIKE '%:episode:%'
                THEN 'legacy-battery:' || status || ':' || date_trunc('minute', COALESCE(
                  (trigger_context->>'voltageOutcomeAt')::timestamptz, updated_at
                ))::text
                ELSE id::text END AS history_key
            FROM maintenance_tasks
            WHERE vehicle_vin = $1
              AND status IN ('resolved', 'canceled')
              AND NOT (COALESCE(trigger_context, '{}'::jsonb) ? 'duplicateVoltageInspection')
            ORDER BY history_key, id DESC
          ) visible_history
        ) recent_history
        WHERE history_rank <= 10
        ORDER BY history_at DESC, id DESC
      `,
      [vin]
    ),
    () => client.query(
      `
        SELECT
          id,
          note_type,
          area,
          title,
          description,
          severity,
          guest_visible,
          active,
          recorded_at,
          resolved_at,
          photo_url
        FROM vehicle_condition_notes
        WHERE vehicle_vin = $1
          AND active = TRUE
          AND guest_visible = TRUE
        ORDER BY recorded_at DESC, id DESC
      `,
      [vin]
    ),
    () => client.query(
      `
        SELECT
          me.id,
          me.rule_id,
          r.rule_code,
          me.event_type,
          me.title,
          r.title AS rule_title,
          me.performed_at AT TIME ZONE 'UTC' AS performed_at,
          me.odometer_miles,
          me.result,
          me.notes,
          me.data,
          me.estimated_labor_hours,
          me.actual_labor_hours,
          me.performed_by,
          me.source,
          me.created_at
        FROM maintenance_events me
        LEFT JOIN maintenance_rules r
          ON r.id = me.rule_id AND r.vehicle_vin = me.vehicle_vin
        WHERE me.vehicle_vin = $1
        ORDER BY
          r.rule_code ASC,
          CASE
            WHEN me.performed_at > NOW() + INTERVAL '7 days' THEN 1
            ELSE 0
          END,
          me.performed_at::date DESC,
          me.odometer_miles DESC NULLS LAST,
          CASE
            WHEN me.result = ANY(ARRAY['pass', 'performed', 'measured', 'not_applicable']) THEN 0
            ELSE 1
          END,
          me.performed_at DESC,
          me.id DESC
      `,
      [vin]
    ),
    () => client.query(
      `
        SELECT
          h.id,
          h.vehicle_id,
          h.odometer_miles,
          h.recorded_at,
          h.source,
          h.trip_id,
          h.reservation_id,
          h.note,
          h.is_correction,
          h.created_at,
          h.updated_at,
          t.guest_name,
          t.trip_start,
          t.trip_end
        FROM vehicle_odometer_history h
        LEFT JOIN trips t
          ON t.id = h.trip_id
        WHERE h.vehicle_id = $1
        ORDER BY h.recorded_at DESC, h.id DESC
        LIMIT 25
      `,
      [vehicle.id]
    ),
  ]);

  const tasks = tasksResult.rows;
  const taskHistory = taskHistoryResult.rows;
  const guestVisibleConditionNotes = notesResult.rows;
  const odometerReadings = odometerHistoryResult.rows.map((row) => ({
    id: row.id,
    vehicleId: row.vehicle_id,
    odometerMiles: toIntOrNull(row.odometer_miles),
    recordedAt: row.recorded_at,
    source: row.source,
    tripId: row.trip_id,
    reservationId: row.reservation_id,
    note: row.note || null,
    isCorrection: Boolean(row.is_correction),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    trip:
      row.trip_id == null
        ? null
        : {
            id: row.trip_id,
            reservationId: row.reservation_id,
            guestName: row.guest_name || null,
            tripStart: row.trip_start,
            tripEnd: row.trip_end,
          },
  }));

  const serviceHistory = historyResult.rows.map((row) => ({
    id: row.id,
    type: row.rule_code || row.event_type,
    title: row.title,
    groupTitle: row.rule_title,
    performedAt: row.performed_at,
    timeRecorded: row.data?.performed_time_recorded === true,
    notes: row.notes,
    data: row.data,
    odometerMiles: toIntOrNull(row.odometer_miles),
    result: row.result,
  }));
  const ruleHistory = historyResult.rows.reduce((acc, row) => {
    const ruleCode = row.rule_code;
    if (!ruleCode) return acc;

    if (!acc[ruleCode]) {
      acc[ruleCode] = [];
    }

    acc[ruleCode].push({
      id: row.id,
      ruleId: row.rule_id,
      performedAt: row.performed_at,
      timeRecorded: row.data?.performed_time_recorded === true,
      odometerMiles: toIntOrNull(row.odometer_miles),
      result: row.result,
      notes: row.notes || null,
      data: row.data || {},
      estimatedLaborHours:
        row.estimated_labor_hours == null ? null : Number(row.estimated_labor_hours),
      actualLaborHours:
        row.actual_labor_hours == null ? null : Number(row.actual_labor_hours),
      performedBy: row.performed_by || null,
      source: row.source || null,
      createdAt: row.created_at || null,
    });

    return acc;
  }, {});

  const hasReviewTask = tasks.some((task) => task.needs_review);
  const hasRentalBlockerTask = tasks.some((task) => task.blocks_rental);
  const hasGuestExportBlockerTask = tasks.some(
    (task) => task.blocks_guest_export
  );

  const hasOverdueRule = ruleStatuses.some((rule) => rule.status === "overdue");
  const hasRentalBlockingOverdueRule = ruleStatuses.some(
    (rule) => rule.status === "overdue" && rule.blocksRentalWhenOverdue
  );
  const hasGuestExportBlockingOverdueRule = ruleStatuses.some(
    (rule) => rule.status === "overdue" && rule.blocksGuestExportWhenOverdue
  );

  return {
    vehicle: {
      vin: vehicle.vin,
      nickname: vehicle.nickname,
      year: vehicle.year,
      make: vehicle.make,
      model: vehicle.model,
      turoVehicleId: vehicle.turo_vehicle_id,
      bouncieVehicleId: vehicle.bouncie_vehicle_id,
      rockautoUrl: vehicle.rockauto_url,
      rockauto_url: vehicle.rockauto_url,
      lockboxPin: vehicle.lockbox_pin || null,
      lockbox_pin: vehicle.lockbox_pin || null,
      lockboxPinPublic: vehicle.lockbox_pin_public !== false,
      lockbox_pin_public: vehicle.lockbox_pin_public !== false,
      batteryInstalledAt: vehicle.battery_installed_at || null,
      battery_installed_at: vehicle.battery_installed_at || null,
      currentOdometerMiles,
      currentOdometerSource,
      onboardingOdometerMiles,
      totalTuroMiles,
      countedTuroMileageTrips,
      estimatedCurrentOdometerMiles: estimatedTripOdometerMiles,
      estimatedTripMiles:
        vehicle.rollup_estimated_trip_miles == null
          ? null
          : Number(vehicle.rollup_estimated_trip_miles),
      odometerRollupCalculatedAt: vehicle.rollup_calculated_at || null,
      batteryVoltageHealth,
      isActive: vehicle.is_active,
    },
    currentOdometerMiles,
    currentOdometerSource,
    onboardingOdometerMiles,
    totalTuroMiles,
    countedTuroMileageTrips,
    estimatedCurrentOdometerMiles: estimatedTripOdometerMiles,
    estimatedTripMiles:
      vehicle.rollup_estimated_trip_miles == null
        ? null
        : Number(vehicle.rollup_estimated_trip_miles),
    odometerRollupCalculatedAt: vehicle.rollup_calculated_at || null,
    batteryVoltageHealth,
    needsReview:
      hasReviewTask ||
      hasRentalBlockerTask ||
      hasGuestExportBlockerTask ||
      hasOverdueRule,
    blocksRental: hasRentalBlockerTask || hasRentalBlockingOverdueRule,
    blocksGuestExport:
      hasGuestExportBlockerTask || hasGuestExportBlockingOverdueRule,
    openTaskCounts: buildPriorityCounts(tasks),
    tasks,
    taskHistory,
    serviceHistory,
    ruleStatuses,
    ruleHistory,
    odometerReadings,
    guestVisibleConditionNotes,
  };
}

module.exports = {
  getVehicleMaintenanceSummary,
};
