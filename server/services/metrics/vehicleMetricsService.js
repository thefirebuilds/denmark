// ------------------------------------------------------------
// /server/services/metrics/vehicleMetricsService.js
// Per-vehicle metrics for the metrics panel card grid.
// ------------------------------------------------------------

const pool = require("../../db");
const { getTripMileageInRange } = require("./tripMileage");
const { resolveMileageStart, applyMileageBaseline } = require("./mileageBaseline");
const { ensureVehicleRuntimeSchema } = require("../vehicles/vehicleRuntimeSchema");
const {
  clampNonNegative,
  getCalendarDaysInRange,
  getDateRange,
  getExpenseTotal,
  getOverlapDays,
  getTripFuelReimbursementValue,
  getTripProratedAmount,
  getTripProratedCount,
  getTripProratedValue,
  getTripRecognizedTollRevenueValue,
  isTripTollAttributedOutstanding,
  isTripTollRecovered,
  roundMoney,
  roundNumber,
  safeDivide,
  toMapBy,
  toNumber,
  tripOverlapsRange,
} = require("./metricHelpers");
const {
  getCapitalMetricsByVehicle,
} = require("./capitalMetricsService");
const {
  getLatestVehicleFmvEstimates,
} = require("../vehicles/fmvEstimateService");
const { ensureVehicleAliasesTable } = require("../vehicles/vehicleAliases");
const { getEnabledLocations } = require("../locations/locationSettings");

function haversineMiles(lat1, lon1, lat2, lon2) {
  const toRadians = (degrees) => (degrees * Math.PI) / 180;
  const earthRadiusMiles = 3958.8;
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return earthRadiusMiles * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function fetchActiveVehicles(client) {
  const { rows } = await client.query(
    `
      SELECT
        id,
        vin,
        COALESCE(canonical_alias.alias, nickname) AS nickname,
        nickname AS stored_nickname,
        make,
        model,
        year,
        turo_vehicle_id,
        turo_vehicle_name,
        current_odometer_miles,
        onboarding_date,
        acquisition_cost,
        COALESCE(alias_list.aliases, ARRAY[]::text[]) AS aliases,
        is_active,
        in_service,
        COALESCE(trip_eligible, true) AS trip_eligible
      FROM vehicles
      LEFT JOIN LATERAL (
        SELECT va.alias
        FROM vehicle_aliases va
        WHERE va.vehicle_id = vehicles.id
          AND va.active = true
          AND lower(COALESCE(va.source, '')) = 'canonical'
        ORDER BY va.updated_at DESC, va.id DESC
        LIMIT 1
      ) canonical_alias ON true
      LEFT JOIN LATERAL (
        SELECT array_agg(va.alias ORDER BY va.alias) AS aliases
        FROM vehicle_aliases va
        WHERE va.vehicle_id = vehicles.id
          AND va.active = true
      ) alias_list ON true
      WHERE is_active = true
        AND in_service = true
      ORDER BY COALESCE(canonical_alias.alias, nickname, vin)
    `
  );

  return rows;
}

async function fetchTripsForVehicles(client, startDate, endDate, options = {}) {
  const includeObdSuggestions = options.includeObdSuggestions === true;
  const obdSelect = includeObdSuggestions
    ? `,
        obd_start.odometer AS obd_start_odometer,
        obd_start.recorded_at AS obd_start_recorded_at,
        obd_end.odometer AS obd_end_odometer,
        obd_end.recorded_at AS obd_end_recorded_at,
        CASE
          WHEN obd_start.odometer IS NOT NULL
           AND obd_end.odometer IS NOT NULL
           AND obd_end.odometer >= obd_start.odometer
          THEN obd_end.odometer - obd_start.odometer
          ELSE NULL
        END AS obd_miles_driven`
    : "";
  const obdJoins = includeObdSuggestions
    ? `
      LEFT JOIN vehicles v
        ON (
          v.turo_vehicle_id = t.turo_vehicle_id
          OR LOWER(v.nickname) = LOWER(t.vehicle_name)
          OR LOWER(v.turo_vehicle_name) = LOWER(t.vehicle_name)
        )
      LEFT JOIN LATERAL (
        SELECT
          ROUND(s.odometer)::integer AS odometer,
          COALESCE(s.odometer_last_updated, s.vehicle_last_updated, s.captured_at) AS recorded_at
        FROM vehicle_telemetry_snapshots s
        WHERE s.service_name = 'dimo'
          AND s.odometer IS NOT NULL
          AND t.trip_start IS NOT NULL
          AND (
            (v.dimo_token_id IS NOT NULL AND s.dimo_token_id = v.dimo_token_id)
            OR (v.vin IS NOT NULL AND LOWER(s.vin) = LOWER(v.vin))
          )
          AND COALESCE(s.odometer_last_updated, s.vehicle_last_updated, s.captured_at)
            BETWEEN (t.trip_start AT TIME ZONE 'America/Chicago') - INTERVAL '3 hours'
                AND (t.trip_start AT TIME ZONE 'America/Chicago') + INTERVAL '3 hours'
        ORDER BY
          ABS(EXTRACT(EPOCH FROM (
            COALESCE(s.odometer_last_updated, s.vehicle_last_updated, s.captured_at)
            - (t.trip_start AT TIME ZONE 'America/Chicago')
          ))) ASC,
          s.id ASC
        LIMIT 1
      ) obd_start ON true
      LEFT JOIN LATERAL (
        SELECT
          ROUND(s.odometer)::integer AS odometer,
          COALESCE(s.odometer_last_updated, s.vehicle_last_updated, s.captured_at) AS recorded_at
        FROM vehicle_telemetry_snapshots s
        WHERE s.service_name = 'dimo'
          AND s.odometer IS NOT NULL
          AND t.trip_end IS NOT NULL
          AND (
            (v.dimo_token_id IS NOT NULL AND s.dimo_token_id = v.dimo_token_id)
            OR (v.vin IS NOT NULL AND LOWER(s.vin) = LOWER(v.vin))
          )
          AND COALESCE(s.odometer_last_updated, s.vehicle_last_updated, s.captured_at)
            BETWEEN (t.trip_end AT TIME ZONE 'America/Chicago') - INTERVAL '3 hours'
                AND (t.trip_end AT TIME ZONE 'America/Chicago') + INTERVAL '3 hours'
        ORDER BY
          ABS(EXTRACT(EPOCH FROM (
            COALESCE(s.odometer_last_updated, s.vehicle_last_updated, s.captured_at)
            - (t.trip_end AT TIME ZONE 'America/Chicago')
          ))) ASC,
          s.id ASC
        LIMIT 1
      ) obd_end ON true`
    : "";

  const { rows } = await client.query(
    `
      SELECT
        t.id,
        t.reservation_id,
        t.guest_name,
        t.vehicle_name,
        t.turo_vehicle_id,
        t.trip_start,
        t.trip_end,
        t.returned_at,
        t.status,
        t.amount,
        t.fuel_reimbursement_total,
        t.starting_odometer,
        t.ending_odometer,
        t.toll_total,
        t.toll_charged_total,
        t.toll_review_status,
        t.workflow_stage,
        t.expense_status,
        t.completed_at,
        t.canceled_at
        ${obdSelect}
      FROM trips t
      ${obdJoins}
      WHERE t.trip_start <= $2
        AND t.deleted_at IS NULL
        AND t.trip_end >= COALESCE($1, t.trip_start)
        AND (
          t.canceled_at IS NULL
          OR COALESCE(t.amount, 0) > 0
        )
    `,
    [startDate, endDate]
  );

  return rows.filter((trip) => tripOverlapsRange(trip, startDate, endDate));
}

function getVehicleAvailabilityDays({
  tripsForVehicle,
  onboardingDate,
  rangeStart,
  rangeEnd,
}) {
  const end = rangeEnd ? new Date(rangeEnd) : null;
  if (!end || Number.isNaN(end.getTime())) return 0;

  const tripStarts = (tripsForVehicle || [])
    .map((trip) => (trip?.trip_start ? new Date(trip.trip_start) : null))
    .filter((date) => date && !Number.isNaN(date.getTime()))
    .sort((a, b) => a.getTime() - b.getTime());

  let availabilityStart = tripStarts[0] || null;

  if (!availabilityStart && onboardingDate) {
    const onboarding = new Date(onboardingDate);
    if (!Number.isNaN(onboarding.getTime())) {
      availabilityStart = onboarding;
    }
  }

  if (!availabilityStart) return 0;

  const effectiveStart =
    rangeStart && !Number.isNaN(new Date(rangeStart).getTime())
      ? new Date(Math.max(new Date(rangeStart).getTime(), availabilityStart.getTime()))
      : availabilityStart;

  if (effectiveStart.getTime() > end.getTime()) return 0;
  return getCalendarDaysInRange(effectiveStart, end);
}

async function fetchExpensesForVehicles(client, startDate, endDate) {
  if (!startDate) {
    const { rows } = await client.query(
      `
        SELECT
          id,
          vehicle_id,
          vendor,
          price,
          tax,
          category,
          notes,
          expense_scope,
          trip_id,
          date,
          is_capitalized
        FROM expenses
        WHERE date <= $1::date
      `,
      [endDate]
    );
    return rows;
  }

  const { rows } = await client.query(
    `
      SELECT
        id,
        vehicle_id,
        vendor,
        price,
        tax,
        category,
        notes,
        expense_scope,
        trip_id,
        date,
        is_capitalized
      FROM expenses
      WHERE date >= $1::date
        AND date <= $2::date
    `,
    [startDate, endDate]
  );

  return rows;
}

function isCapitalLayoutExpense(expense) {
  if (expense?.is_capitalized === true) return true;

  const category = String(expense?.category || "").trim().toLowerCase();
  const normalizedCategory = category.replace(/[^a-z0-9]+/g, " ");

  return normalizedCategory === "vehicle onboard";
}

function getPreviousDateRange(startDate, endDate) {
  if (!startDate || !endDate) return { startDate: null, endDate: null };

  const days = getCalendarDaysInRange(startDate, endDate);
  if (!days) return { startDate: null, endDate: null };

  const previousEnd = new Date(startDate);
  previousEnd.setDate(previousEnd.getDate() - 1);
  previousEnd.setHours(23, 59, 59, 999);

  const previousStart = new Date(previousEnd);
  previousStart.setDate(previousStart.getDate() - days + 1);
  previousStart.setHours(0, 0, 0, 0);

  return { startDate: previousStart, endDate: previousEnd };
}

function getOperatingExpenseTotal(expenses = []) {
  return expenses
    .filter((expense) => !isCapitalLayoutExpense(expense))
    .reduce((sum, expense) => sum + getExpenseTotal(expense), 0);
}

async function fetchTollExposureForVehicles(client, startDate, endDate) {
  const dateFilter = startDate
    ? `tc.trxn_at >= $1::timestamp AND tc.trxn_at <= $2::timestamp`
    : `tc.trxn_at <= $1::timestamp`;
  const params = startDate ? [startDate, endDate] : [endDate];

  const { rows } = await client.query(
    `
      SELECT
        v.id AS vehicle_id,
        COUNT(*)::int AS toll_charge_count,
        COALESCE(SUM(ABS(tc.amount)), 0)::numeric AS toll_charge_total,
        COUNT(*) FILTER (
          WHERE NOT (
            COALESCE(t.toll_review_status, '') IN ('billed', 'waived')
            OR COALESCE(tc.review_status, '') IN ('billed', 'waived', 'ignored', 'reviewed')
          )
        )::int AS unresolved_toll_charge_count,
        COALESCE(
          SUM(ABS(tc.amount)) FILTER (
            WHERE NOT (
              COALESCE(t.toll_review_status, '') IN ('billed', 'waived')
              OR COALESCE(tc.review_status, '') IN ('billed', 'waived', 'ignored', 'reviewed')
            )
          ),
          0
        )::numeric AS unresolved_toll_charge_total
      FROM toll_charges tc
      JOIN vehicles v
        ON tc.matched_vehicle_id = v.id
        OR (
          COALESCE(v.license_plate, '') <> ''
          AND UPPER(COALESCE(tc.license_plate_normalized, tc.license_plate, '')) =
            UPPER(v.license_plate)
        )
      LEFT JOIN trips t
        ON t.id = tc.matched_trip_id
      WHERE ${dateFilter}
        AND COALESCE(v.is_active, true) = true
        AND COALESCE(v.in_service, true) = true
      GROUP BY v.id
    `,
    params
  );

  return rows;
}

async function fetchVehicleOdometerAnchors(client, startDate, endDate) {
  const { rows } = await client.query(
    `
      SELECT
        v.id AS vehicle_id,
        first_trip.starting_odometer AS first_trip_start_odometer,
        first_trip.trip_start AS first_trip_start,

        start_before.odometer_miles AS start_before_odometer,
        start_before.recorded_at AS start_before_recorded_at,

        start_in_range.odometer_miles AS start_in_range_odometer,
        start_in_range.recorded_at AS start_in_range_recorded_at,

        end_row.odometer_miles AS end_odometer,
        end_row.recorded_at AS end_recorded_at

      FROM vehicles v

      LEFT JOIN LATERAL (
        SELECT t.starting_odometer, t.trip_start
        FROM trips t
        WHERE t.canceled_at IS NULL
          AND t.trip_start <= $2::timestamp
          AND (
            t.turo_vehicle_id = v.turo_vehicle_id
            OR LOWER(TRIM(t.vehicle_name)) = LOWER(TRIM(v.nickname))
            OR LOWER(TRIM(t.vehicle_name)) = LOWER(TRIM(v.turo_vehicle_name))
            OR EXISTS (
              SELECT 1 FROM vehicle_aliases va
              WHERE va.vehicle_id = v.id AND va.active = true
                AND LOWER(TRIM(va.alias)) = LOWER(TRIM(t.vehicle_name))
            )
          )
        ORDER BY t.trip_start ASC, t.id ASC
        LIMIT 1
      ) first_trip ON true

      LEFT JOIN LATERAL (
        SELECT h.odometer_miles, h.recorded_at
        FROM vehicle_odometer_history h
        WHERE h.vehicle_id = v.id
          AND $1::timestamp IS NOT NULL
          AND h.recorded_at <= $1::timestamp
        ORDER BY h.recorded_at DESC
        LIMIT 1
      ) start_before ON true

      LEFT JOIN LATERAL (
        SELECT h.odometer_miles, h.recorded_at
        FROM vehicle_odometer_history h
        WHERE h.vehicle_id = v.id
          AND (
            (
              $1::timestamp IS NOT NULL
              AND h.recorded_at >= $1::timestamp
            )
            OR $1::timestamp IS NULL
          )
          AND h.recorded_at <= $2::timestamp
        ORDER BY h.recorded_at ASC
        LIMIT 1
      ) start_in_range ON true

      LEFT JOIN LATERAL (
        SELECT h.odometer_miles, h.recorded_at
        FROM vehicle_odometer_history h
        WHERE h.vehicle_id = v.id
          AND h.recorded_at <= $2::timestamp
        ORDER BY h.recorded_at DESC
        LIMIT 1
      ) end_row ON true

      WHERE v.is_active = true
        AND v.in_service = true
    `,
    [startDate, endDate]
  );

  return rows;
}

async function fetchOffTripAuditReviews(client) {
  const { rows } = await client.query(
    `
      SELECT value
      FROM app_settings
      WHERE key = 'metrics.off_trip_audit_reviews'
      LIMIT 1
    `
  );

  const value = rows[0]?.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return value;
}

function isTripActiveAtRangeEnd(trip, endDate) {
  if (!trip || !endDate) return false;
  if (trip.canceled_at) return false;

  const rangeEnd = new Date(endDate);
  const tripStart = trip.trip_start ? new Date(trip.trip_start) : null;
  const tripEnd = trip.trip_end ? new Date(trip.trip_end) : null;

  if (
    !tripStart ||
    Number.isNaN(rangeEnd.getTime()) ||
    Number.isNaN(tripStart.getTime())
  ) {
    return false;
  }

  if (tripStart > rangeEnd) return false;

  if (!tripEnd || Number.isNaN(tripEnd.getTime())) {
    return true;
  }

  return tripEnd >= rangeEnd;
}

function hasOpenTripAtRangeEnd(trips, endDate) {
  return (trips || []).some((trip) => isTripActiveAtRangeEnd(trip, endDate));
}

function buildTripVehicleKeyMaps(vehicles) {
  const byTuroVehicleId = new Map();
  const byVehicleName = new Map();

  for (const vehicle of vehicles) {
    if (vehicle.turo_vehicle_id) {
      byTuroVehicleId.set(String(vehicle.turo_vehicle_id), String(vehicle.id));
    }

    const names = [
      vehicle.nickname,
      vehicle.stored_nickname,
      vehicle.turo_vehicle_name,
      ...(Array.isArray(vehicle.aliases) ? vehicle.aliases : []),
    ];
    for (const name of names) {
      const normalized = String(name || "").trim().toLowerCase();
      if (normalized) byVehicleName.set(normalized, String(vehicle.id));
    }
  }

  return { byTuroVehicleId, byVehicleName };
}

function resolveTripVehicleId(trip, maps) {
  if (
    trip?.turo_vehicle_id &&
    maps.byTuroVehicleId.has(String(trip.turo_vehicle_id))
  ) {
    return maps.byTuroVehicleId.get(String(trip.turo_vehicle_id));
  }

  const normalizedVehicleName = String(trip?.vehicle_name || "").trim().toLowerCase();
  if (normalizedVehicleName && maps.byVehicleName.has(normalizedVehicleName)) {
    return maps.byVehicleName.get(normalizedVehicleName);
  }

  return null;
}

function getTripSortTime(trip, fieldName) {
  const value = trip?.[fieldName];
  if (!value) return 0;

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function calculateTripOffTripMiles(trips) {
  const odometerTrips = (trips || [])
    .filter((trip) => !isCanceledMileageTrip(trip) && toNumber(trip?.starting_odometer, null) != null)
    .slice()
    .sort((a, b) => {
      const startDiff =
        getTripSortTime(a, "trip_start") - getTripSortTime(b, "trip_start");
      if (startDiff) return startDiff;
      return Number(a.id || 0) - Number(b.id || 0);
    });

  if (!odometerTrips.length) {
    return {
      offTripMiles: 0,
      tripMiles: 0,
      totalMiles: 0,
      firstTripStartOdometer: null,
      lastClosedTripEndOdometer: null,
      closedTripCount: 0,
      skippedClosedTripCount: 0,
      confidence: "missing",
    };
  }

  let firstTripStartOdometer = null;
  let lastClosedTripEndOdometer = null;
  let lastKnownOdometer = null;
  const mileageAudit = calculateTripOffTripAudit(trips);
  const offTripMiles = mileageAudit.segments.reduce((sum, segment) => sum + segment.off_trip_miles, 0);
  let tripMiles = 0;
  let tripOdometerCount = 0;
  let skippedTripOdometerCount = 0;

  for (const trip of odometerTrips) {
    const startOdometer = toNumber(trip.starting_odometer, null);
    const endOdometer = toNumber(trip.ending_odometer, null);

    if (startOdometer == null) {
      skippedTripOdometerCount += 1;
      continue;
    }

    if (firstTripStartOdometer == null) {
      firstTripStartOdometer = startOdometer;
      lastKnownOdometer = startOdometer;
    }

    if (lastKnownOdometer != null && startOdometer > lastKnownOdometer) {
      lastKnownOdometer = startOdometer;
    }

    if (endOdometer == null) {
      tripOdometerCount += 1;
      continue;
    }

    if (endOdometer < startOdometer) {
      skippedTripOdometerCount += 1;
      continue;
    }

    if (lastKnownOdometer != null && endOdometer < lastKnownOdometer) {
      skippedTripOdometerCount += 1;
      continue;
    }

    tripMiles += Math.max(
      0,
      endOdometer - Math.max(startOdometer, lastKnownOdometer || startOdometer)
    );
    lastKnownOdometer = endOdometer;
    lastClosedTripEndOdometer = endOdometer;
    tripOdometerCount += 1;
  }

  if (
    firstTripStartOdometer == null ||
    lastClosedTripEndOdometer == null ||
    lastClosedTripEndOdometer < firstTripStartOdometer
  ) {
    return {
      offTripMiles: clampNonNegative(offTripMiles),
      tripMiles,
      totalMiles: 0,
      firstTripStartOdometer,
      lastClosedTripEndOdometer,
      closedTripCount: tripOdometerCount,
      skippedClosedTripCount: skippedTripOdometerCount,
      confidence: "low",
    };
  }

  const totalMiles = lastKnownOdometer - firstTripStartOdometer;

  return {
    offTripMiles: clampNonNegative(offTripMiles),
    tripMiles,
    totalMiles,
    firstTripStartOdometer,
    lastClosedTripEndOdometer,
    closedTripCount: tripOdometerCount,
    skippedClosedTripCount: skippedTripOdometerCount,
    confidence: skippedTripOdometerCount > 0 ? "medium" : "high",
  };
}

function getObdOdometerSuggestionFields(trip) {
  const start = toNumber(trip?.obd_start_odometer, null);
  const end = toNumber(trip?.obd_end_odometer, null);

  return {
    obd_start_odometer: start,
    obd_start_recorded_at: trip?.obd_start_recorded_at ?? null,
    obd_end_odometer: end,
    obd_end_recorded_at: trip?.obd_end_recorded_at ?? null,
    obd_miles_driven:
      start != null && end != null && end >= start
        ? clampNonNegative(end - start)
        : null,
    odometer_suggestion_source:
      start != null || end != null ? "dimo_obd" : null,
  };
}

function isCanceledMileageTrip(trip) {
  return Boolean(trip?.canceled_at) ||
    ["canceled", "cancelled"].includes(String(trip?.status || "").toLowerCase()) ||
    String(trip?.workflow_stage || "").toLowerCase() === "canceled";
}

function calculateTripOffTripAudit(trips, endDate = null) {
  const odometerTrips = (trips || [])
    .filter(trip => !isCanceledMileageTrip(trip))
    .slice()
    .sort((a, b) => {
      const startDiff =
        getTripSortTime(a, "trip_start") - getTripSortTime(b, "trip_start");
      if (startDiff) return startDiff;
      return Number(a.id || 0) - Number(b.id || 0);
    });

  const segments = [];
  const skippedTrips = [];
  let lastKnownOdometer = null;
  let lastClosedTrip = null;

  for (const trip of odometerTrips) {
    const startOdometer = toNumber(trip.starting_odometer, null);
    const endOdometer = toNumber(trip.ending_odometer, null);

    if (startOdometer == null) {
      skippedTrips.push({
        trip_id: trip?.id ?? null,
        reservation_id: trip?.reservation_id ?? null,
        guest_name: trip?.guest_name ?? null,
        trip_start: trip?.trip_start ?? null,
        trip_end: trip?.trip_end ?? null,
        starting_odometer: null,
        ending_odometer: endOdometer,
        reason: "missing starting odometer",
        associated_open_trip: isTripActiveAtRangeEnd(trip, endDate),
        anchor_previous_reservation_id: lastClosedTrip?.reservation_id ?? null,
        anchor_previous_guest_name: lastClosedTrip?.guest_name ?? null,
        anchor_previous_trip_end: lastClosedTrip?.trip_end ?? null,
        anchor_previous_ending_odometer: lastKnownOdometer,
        ...getObdOdometerSuggestionFields(trip),
      });
      // The interval leading into this trip has an unknown split. A usable
      // checkout reading can still establish the next off-trip boundary.
      lastKnownOdometer = endOdometer != null && endOdometer > 0 ? endOdometer : null;
      lastClosedTrip = lastKnownOdometer == null ? null : trip;
      continue;
    }

    if (lastKnownOdometer == null) {
      lastKnownOdometer = startOdometer;
    }

    const previousEnd = lastClosedTrip?.returned_at || lastClosedTrip?.trip_end;
    const previousTripEndMs = previousEnd ? new Date(previousEnd).getTime() : NaN;
    const nextTripStartMs = trip?.trip_start ? new Date(trip.trip_start).getTime() : NaN;
    if (lastClosedTrip && lastKnownOdometer != null && startOdometer > lastKnownOdometer &&
        (endOdometer == null || endOdometer >= startOdometer) &&
        Number.isFinite(previousTripEndMs) && Number.isFinite(nextTripStartMs) && nextTripStartMs >= previousTripEndMs) {
      const gapMiles = clampNonNegative(startOdometer - lastKnownOdometer);

      segments.push({
        previous_trip_id: lastClosedTrip?.id ?? null,
        previous_reservation_id: lastClosedTrip?.reservation_id ?? null,
        previous_guest_name: lastClosedTrip?.guest_name ?? null,
        previous_trip_end: previousEnd,
        previous_ending_odometer: lastKnownOdometer,
        next_trip_id: trip?.id ?? null,
        next_reservation_id: trip?.reservation_id ?? null,
        next_guest_name: trip?.guest_name ?? null,
        next_trip_start: trip?.trip_start ?? null,
        next_starting_odometer: startOdometer,
        off_trip_miles: gapMiles,
        gap_days:
          Number.isFinite(previousTripEndMs) && Number.isFinite(nextTripStartMs)
            ? roundNumber(
                (nextTripStartMs - previousTripEndMs) / (1000 * 60 * 60 * 24),
                2
              )
            : null,
      });

      lastKnownOdometer = startOdometer;
    }

    if (endOdometer == null) {
      const associatedOpenTrip = isTripActiveAtRangeEnd(trip, endDate);
      skippedTrips.push({
        trip_id: trip?.id ?? null,
        reservation_id: trip?.reservation_id ?? null,
        guest_name: trip?.guest_name ?? null,
        trip_start: trip?.trip_start ?? null,
        trip_end: trip?.trip_end ?? null,
        starting_odometer: startOdometer,
        ending_odometer: null,
        reason: associatedOpenTrip
          ? "open trip at range end"
          : "missing ending odometer",
        associated_open_trip: associatedOpenTrip,
        anchor_previous_reservation_id: lastClosedTrip?.reservation_id ?? null,
        anchor_previous_guest_name: lastClosedTrip?.guest_name ?? null,
        anchor_previous_trip_end: lastClosedTrip?.trip_end ?? null,
        anchor_previous_ending_odometer: lastKnownOdometer,
        ...getObdOdometerSuggestionFields(trip),
      });
      lastKnownOdometer = null;
      lastClosedTrip = null;
      continue;
    }

    if (endOdometer < startOdometer) {
      skippedTrips.push({
        trip_id: trip?.id ?? null,
        reservation_id: trip?.reservation_id ?? null,
        guest_name: trip?.guest_name ?? null,
        trip_start: trip?.trip_start ?? null,
        trip_end: trip?.trip_end ?? null,
        starting_odometer: startOdometer,
        ending_odometer: endOdometer,
        reason: "ending odometer before starting odometer",
        anchor_previous_reservation_id: lastClosedTrip?.reservation_id ?? null,
        anchor_previous_guest_name: lastClosedTrip?.guest_name ?? null,
        anchor_previous_trip_end: lastClosedTrip?.trip_end ?? null,
        anchor_previous_ending_odometer: lastKnownOdometer,
        ...getObdOdometerSuggestionFields(trip),
      });
      lastKnownOdometer = null;
      lastClosedTrip = null;
      continue;
    }

    if (lastKnownOdometer != null && endOdometer < lastKnownOdometer) {
      skippedTrips.push({
        trip_id: trip?.id ?? null,
        reservation_id: trip?.reservation_id ?? null,
        guest_name: trip?.guest_name ?? null,
        trip_start: trip?.trip_start ?? null,
        trip_end: trip?.trip_end ?? null,
        starting_odometer: startOdometer,
        ending_odometer: endOdometer,
        reason: "trip odometer regressed below prior known vehicle odometer",
        anchor_previous_reservation_id: lastClosedTrip?.reservation_id ?? null,
        anchor_previous_guest_name: lastClosedTrip?.guest_name ?? null,
        anchor_previous_trip_end: lastClosedTrip?.trip_end ?? null,
        anchor_previous_ending_odometer: lastKnownOdometer,
        ...getObdOdometerSuggestionFields(trip),
      });
      lastKnownOdometer = null;
      lastClosedTrip = null;
      continue;
    }

    lastKnownOdometer = endOdometer;
    lastClosedTrip = trip;
  }

  return {
    segments,
    skippedTrips,
  };
}

function buildSegmentAuditKey(segment) {
  return [
    "segment",
    segment.vehicle_id,
    segment.previous_trip_id ?? "start",
    segment.next_trip_id ?? "next",
  ].join(":");
}

function buildSkippedTripAuditKey(skippedTrip) {
  return [
    "skipped",
    skippedTrip.vehicle_id,
    skippedTrip.trip_id ?? skippedTrip.reservation_id ?? "trip",
  ].join(":");
}

function normalizeAuditReview(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      review_status: null,
      review_reason: null,
      reconciled_off_trip_miles: null,
      reviewed_at: null,
    };
  }

  const reviewStatus =
    typeof value.review_status === "string" && value.review_status.trim() !== ""
      ? value.review_status.trim().toLowerCase()
      : null;

  const reviewReason =
    typeof value.review_reason === "string" && value.review_reason.trim() !== ""
      ? value.review_reason.trim()
      : null;

  const reviewedAt =
    typeof value.reviewed_at === "string" && value.reviewed_at.trim() !== ""
      ? value.reviewed_at
      : null;

  const reconciledOffTripMiles =
    value.reconciled_off_trip_miles === "" ||
    value.reconciled_off_trip_miles == null
      ? null
      : toNumber(value.reconciled_off_trip_miles, null);

  return {
    review_status: reviewStatus,
    review_reason: reviewReason,
    reconciled_off_trip_miles: reconciledOffTripMiles,
    reviewed_at: reviewedAt,
  };
}

function applyAuditReview(row, reviewMap, keyBuilder) {
  const auditKey = keyBuilder(row);
  const review = normalizeAuditReview(reviewMap?.[auditKey]);
  const hasManualReview = Boolean(
    review.review_status ||
      review.review_reason ||
      review.reconciled_off_trip_miles != null
  );
  const rawOffTripMiles =
    row?.off_trip_miles == null ? null : Number(row.off_trip_miles);
  const effectiveOffTripMiles =
    review.reconciled_off_trip_miles != null
      ? review.reconciled_off_trip_miles
      : rawOffTripMiles;

  return {
    ...row,
    audit_key: auditKey,
    raw_off_trip_miles: rawOffTripMiles,
    off_trip_miles: effectiveOffTripMiles,
    ...review,
    is_manual_reviewed: hasManualReview,
    is_reviewed: hasManualReview,
  };
}

function isAccountedOffTripReview(row) {
  return Boolean(
    row?.review_status ||
      row?.review_reason ||
      row?.reconciled_off_trip_miles != null ||
      row?.auto_accounted === true
  );
}

function applyAutomaticOffTripReview(row, autoReviewMap) {
  if (isAccountedOffTripReview(row)) return row;
  const autoReview = row?.audit_key ? autoReviewMap?.[row.audit_key] : null;
  if (!autoReview) return row;

  return {
    ...row,
    auto_accounted: true,
    auto_accounting_code: autoReview.code || "known_geo_transfer",
    auto_accounting_reason:
      autoReview.reason || "Known geo transfer between configured locations",
    auto_accounting_route: autoReview.route || null,
    auto_accounting_locations: autoReview.locations || [],
    auto_accounting_observed_at: autoReview.observedAt || null,
    review_status: row.review_status || "validated",
    review_reason:
      row.review_reason ||
      autoReview.reason ||
      "Known geo transfer between configured locations",
    is_reviewed: true,
  };
}

function collapseLocationRuns(rows) {
  const runs = [];
  for (const row of rows || []) {
    if (!row?.location) continue;
    const previous = runs[runs.length - 1];
    if (previous && previous.location.id === row.location.id) {
      previous.lastSeenAt = row.seenAt;
      previous.count += 1;
      continue;
    }

    runs.push({
      location: row.location,
      firstSeenAt: row.seenAt,
      lastSeenAt: row.seenAt,
      count: 1,
    });
  }
  return runs;
}

function getMatchingKnownLocation(row, locations) {
  const lat = toNumber(row?.latitude, null);
  const lon = toNumber(row?.longitude, null);
  if (lat == null || lon == null) return null;

  let best = null;
  for (const location of locations || []) {
    const locationLat = toNumber(location.latitude, null);
    const locationLon = toNumber(location.longitude, null);
    const radiusMiles = toNumber(location.radiusMiles, 0.15);
    if (locationLat == null || locationLon == null || !(radiusMiles > 0)) {
      continue;
    }

    const distance = haversineMiles(lat, lon, locationLat, locationLon);
    if (distance <= radiusMiles && (!best || distance < best.distanceMiles)) {
      best = {
        id: String(location.id || location.label),
        label: location.label || location.id || "Known location",
        kind: location.kind || "custom",
        distanceMiles: roundNumber(distance, 3),
      };
    }
  }
  return best;
}

function getSegmentAutoAccounting(segment, telemetryRows) {
  const startMs = segment?.previous_trip_end
    ? new Date(segment.previous_trip_end).getTime()
    : NaN;
  const endMs = segment?.next_trip_start
    ? new Date(segment.next_trip_start).getTime()
    : NaN;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return null;
  }

  const segmentRows = (telemetryRows || []).filter((row) => {
    const seenMs = row?.seenAt ? new Date(row.seenAt).getTime() : NaN;
    return Number.isFinite(seenMs) && seenMs >= startMs && seenMs <= endMs;
  });
  const runs = collapseLocationRuns(segmentRows);
  if (runs.length < 2) return null;

  const locationIds = runs.map((run) => run.location.id);
  const changedLocations = locationIds.some(
    (id, index) => index > 0 && id !== locationIds[index - 1]
  );
  if (!changedLocations) return null;

  const routeLocations = runs.map((run) => ({
    id: run.location.id,
    label: run.location.label,
    kind: run.location.kind,
    firstSeenAt: run.firstSeenAt,
    lastSeenAt: run.lastSeenAt,
    samples: run.count,
  }));
  const route = routeLocations.map((location) => location.label).join(" -> ");

  return {
    code: "known_geo_transfer",
    reason: `Known geo transfer: ${route}`,
    route,
    locations: routeLocations,
    observedAt: routeLocations[routeLocations.length - 1]?.lastSeenAt || null,
  };
}

async function fetchAutomaticOffTripReviewMap(client, vehicles, trips, endDate) {
  const locations = await getEnabledLocations();
  if (!locations.length || !vehicles?.length || !trips?.length) return {};

  const vehicleTrips = new Map();
  const maps = buildTripVehicleKeyMaps(vehicles);
  for (const trip of trips || []) {
    const vehicleId = resolveTripVehicleId(trip, maps);
    if (!vehicleId) continue;
    if (!vehicleTrips.has(vehicleId)) vehicleTrips.set(vehicleId, []);
    vehicleTrips.get(vehicleId).push(trip);
  }

  const segments = [];
  for (const [vehicleId, tripsForVehicle] of vehicleTrips.entries()) {
    const audit = calculateTripOffTripAudit(tripsForVehicle, endDate);
    for (const segment of audit.segments) {
      segments.push({
        vehicle_id: vehicleId,
        ...segment,
      });
    }
  }
  if (!segments.length) return {};

  const vehicleIds = Array.from(
    new Set(segments.map((segment) => Number(segment.vehicle_id)))
  ).filter(Number.isFinite);
  const windowStarts = segments
    .map((segment) => (segment.previous_trip_end ? new Date(segment.previous_trip_end) : null))
    .filter((date) => date && !Number.isNaN(date.getTime()));
  const windowEnds = segments
    .map((segment) => (segment.next_trip_start ? new Date(segment.next_trip_start) : null))
    .filter((date) => date && !Number.isNaN(date.getTime()));
  if (!vehicleIds.length || !windowStarts.length || !windowEnds.length) return {};

  const rangeStart = new Date(Math.min(...windowStarts.map((date) => date.getTime())));
  const rangeEnd = new Date(Math.max(...windowEnds.map((date) => date.getTime())));

  const { rows } = await client.query(
    `
      SELECT
        v.id AS vehicle_id,
        s.latitude,
        s.longitude,
        COALESCE(s.location_last_updated, s.vehicle_last_updated, s.captured_at) AS seen_at
      FROM vehicle_telemetry_snapshots s
      JOIN vehicles v
        ON (
          s.vin IS NOT NULL
          AND s.vin <> ''
          AND v.vin IS NOT NULL
          AND LOWER(s.vin) = LOWER(v.vin)
        )
        OR (
          s.dimo_token_id IS NOT NULL
          AND v.dimo_token_id IS NOT NULL
          AND s.dimo_token_id = v.dimo_token_id
        )
        OR (
          s.external_vehicle_key IS NOT NULL
          AND v.external_vehicle_key IS NOT NULL
          AND s.external_vehicle_key = v.external_vehicle_key
        )
      WHERE v.id = ANY($1::int[])
        AND s.latitude IS NOT NULL
        AND s.longitude IS NOT NULL
        AND COALESCE(s.location_last_updated, s.vehicle_last_updated, s.captured_at) >= $2::timestamptz
        AND COALESCE(s.location_last_updated, s.vehicle_last_updated, s.captured_at) <= $3::timestamptz
      ORDER BY v.id, COALESCE(s.location_last_updated, s.vehicle_last_updated, s.captured_at), s.id
    `,
    [vehicleIds, rangeStart.toISOString(), rangeEnd.toISOString()]
  );

  const telemetryByVehicle = new Map();
  for (const row of rows) {
    const location = getMatchingKnownLocation(row, locations);
    if (!location) continue;
    const vehicleId = String(row.vehicle_id);
    if (!telemetryByVehicle.has(vehicleId)) telemetryByVehicle.set(vehicleId, []);
    telemetryByVehicle.get(vehicleId).push({
      seenAt: row.seen_at,
      latitude: row.latitude,
      longitude: row.longitude,
      location,
    });
  }

  const autoReviewMap = {};
  for (const segment of segments) {
    const autoReview = getSegmentAutoAccounting(
      segment,
      telemetryByVehicle.get(String(segment.vehicle_id)) || []
    );
    if (!autoReview) continue;
    autoReviewMap[buildSegmentAuditKey(segment)] = autoReview;
  }

  return autoReviewMap;
}

function calculateAccountedOffTripMiles(
  trips,
  endDate,
  reviewMap,
  vehicleId,
  autoReviewMap = {}
) {
  const audit = calculateTripOffTripAudit(trips, endDate);
  const segments = audit.segments.map((segment) =>
    applyAutomaticOffTripReview(
      applyAuditReview(
        {
          vehicle_id: vehicleId,
          ...segment,
        },
        reviewMap,
        buildSegmentAuditKey
      ),
      autoReviewMap
    )
  );
  const skippedTrips = audit.skippedTrips.map((trip) =>
    applyAuditReview(
      {
        vehicle_id: vehicleId,
        ...trip,
      },
      reviewMap,
      buildSkippedTripAuditKey
    )
  );

  const rows = [...segments, ...skippedTrips];
  const accountedMiles = rows
    .filter(isAccountedOffTripReview)
    .reduce((sum, row) => sum + Number(row?.off_trip_miles ?? 0), 0);
  const totalReviewedMiles = rows.reduce(
    (sum, row) => sum + Number(row?.off_trip_miles ?? 0),
    0
  );

  return {
    accountedOffTripMiles: clampNonNegative(accountedMiles),
    unaccountedOffTripMiles: clampNonNegative(
      totalReviewedMiles - accountedMiles
    ),
  };
}

function resolveAnchorStart(anchor, rangeStart) {
  return resolveMileageStart(anchor, rangeStart);
}

function calculateFleetOperatingMileageBasis({
  vehicles = [],
  trips = [],
  odometerAnchors = [],
  startDate,
  endDate,
}) {
  const odometerMap = toMapBy(odometerAnchors, (row) => String(row.vehicle_id));
  const maps = buildTripVehicleKeyMaps(vehicles);
  const vehicleTrips = new Map();

  for (const vehicle of vehicles) {
    vehicleTrips.set(String(vehicle.id), []);
  }

  for (const trip of trips) {
    const vehicleId = resolveTripVehicleId(trip, maps);
    if (!vehicleId || !vehicleTrips.has(vehicleId)) continue;
    vehicleTrips.get(vehicleId).push(trip);
  }

  return vehicles.reduce((sum, vehicle) => {
    const vehicleId = String(vehicle.id);
    const anchor = odometerMap.get(vehicleId) || {};
    const resolvedStart = resolveAnchorStart(anchor, startDate);
    const resolvedEnd =
      anchor?.end_odometer != null ? toNumber(anchor.end_odometer) : null;

    let totalMiles = 0;
    if (
      resolvedStart.odometer != null &&
      resolvedEnd != null &&
      resolvedEnd >= resolvedStart.odometer
    ) {
      totalMiles = resolvedEnd - resolvedStart.odometer;
    }

    return sum + (totalMiles > 0 ? totalMiles : 0);
  }, 0);
}

function getRangeDayCount(startDate, endDate) {
  const end = endDate ? new Date(endDate) : null;
  if (!(end instanceof Date) || Number.isNaN(end.getTime())) {
    return 0;
  }

  if (!startDate) {
    return 90;
  }

  const start = new Date(startDate);
  if (Number.isNaN(start.getTime())) {
    return 0;
  }

  const msPerDay = 1000 * 60 * 60 * 24;
  return Math.max(1, Math.ceil((end - start) / msPerDay));
}

function getDaysSinceOnboarding(onboardingDate) {
  if (!onboardingDate) return 0;

  const onboard = new Date(onboardingDate);
  if (Number.isNaN(onboard.getTime())) return 0;

  const now = new Date();
  const msPerDay = 1000 * 60 * 60 * 24;
  return Math.max(1, Math.ceil((now - onboard) / msPerDay));
}

function getDaysActive(onboardingDate) {
  if (!onboardingDate) return null;

  const onboard = new Date(onboardingDate);
  if (Number.isNaN(onboard.getTime())) return null;

  const now = new Date();
  if (onboard > now) return 0;

  const msPerDay = 1000 * 60 * 60 * 24;
  return Math.max(1, Math.ceil((now - onboard) / msPerDay));
}

function projectPayoff({
  capitalBasis,
  capitalRecovered,
  capitalRemaining,
  capitalBookedFuture,
  capitalRemainingAfterBooked,
  capitalBookedFutureLastTripEnd,
  tripIncome,
  tripCountOverlapping,
  startDate,
  endDate,
  onboardingDate,
}) {
  const rangeDays = getRangeDayCount(startDate, endDate);
  const daysSinceOnboarding = getDaysSinceOnboarding(onboardingDate);

  const recentDailyRecovery =
    rangeDays > 0 ? safeDivide(tripIncome, rangeDays, 0) : 0;

  const lifetimeDailyRecovery =
    daysSinceOnboarding > 0
      ? safeDivide(capitalRecovered, daysSinceOnboarding, 0)
      : 0;

  let chosenDailyRecovery = 0;
  let projectedPayoffStatus = "no_revenue";

  if (toNumber(capitalBasis) <= 0) {
    return {
      capital_recovery_rate_monthly: 0,
      projected_recovery_rate_monthly: 0,
      projected_payoff_days: null,
      projected_payoff_date: null,
      projected_payoff_status: "no_basis",
      payoff_confidence: "none",
    };
  }

  if (toNumber(capitalRemaining) <= 0) {
    return {
      capital_recovery_rate_monthly: 0,
      projected_recovery_rate_monthly: 0,
      projected_payoff_days: 0,
      projected_payoff_date: null,
      projected_payoff_status: "paid_off",
      payoff_confidence: "complete",
    };
  }

  const bookedFuture = toNumber(capitalBookedFuture);
  const remainingAfterBooked = toNumber(capitalRemainingAfterBooked, capitalRemaining);
  const bookedLastEnd = capitalBookedFutureLastTripEnd
    ? new Date(capitalBookedFutureLastTripEnd)
    : null;
  const bookedLastEndValid =
    bookedLastEnd && !Number.isNaN(bookedLastEnd.getTime()) ? bookedLastEnd : null;

  if (bookedFuture > 0 && remainingAfterBooked <= 0 && bookedLastEndValid) {
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const projectedDays = Math.max(
      1,
      Math.ceil((bookedLastEndValid.getTime() - today.getTime()) / 86400000)
    );

    return {
      capital_recovery_rate_monthly: roundMoney(lifetimeDailyRecovery * 30),
      projected_recovery_rate_monthly: roundMoney(bookedFuture),
      projected_payoff_days: projectedDays,
      projected_payoff_date: bookedLastEndValid.toISOString(),
      projected_payoff_status: "projected_booked",
      payoff_confidence: "high",
    };
  }

  if (recentDailyRecovery > 0 && tripCountOverlapping >= 2) {
    chosenDailyRecovery = recentDailyRecovery;
    projectedPayoffStatus = "projected_recent";
  } else if (recentDailyRecovery > 0 && lifetimeDailyRecovery > 0) {
    chosenDailyRecovery =
      recentDailyRecovery * 0.65 + lifetimeDailyRecovery * 0.35;
    projectedPayoffStatus = "projected_blended";
  } else if (lifetimeDailyRecovery > 0) {
    chosenDailyRecovery = lifetimeDailyRecovery;
    projectedPayoffStatus = "projected_lifetime";
  }

  if (chosenDailyRecovery <= 0) {
    return {
      capital_recovery_rate_monthly: 0,
      projected_recovery_rate_monthly: 0,
      projected_payoff_days: null,
      projected_payoff_date: null,
      projected_payoff_status: "no_revenue",
      payoff_confidence: "low",
    };
  }

  const projectedRemaining =
    bookedFuture > 0 ? Math.max(remainingAfterBooked, 0) : toNumber(capitalRemaining);
  const paceDays = Math.max(
    1,
    Math.ceil(projectedRemaining / chosenDailyRecovery)
  );

  const anchor = new Date();
  anchor.setHours(12, 0, 0, 0);
  let projectedDays = paceDays;

  if (bookedFuture > 0 && bookedLastEndValid && remainingAfterBooked > 0) {
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const bookedDays = Math.max(
      0,
      Math.ceil((bookedLastEndValid.getTime() - today.getTime()) / 86400000)
    );
    projectedDays = bookedDays + paceDays;
  }

  anchor.setDate(anchor.getDate() + projectedDays);

  let payoffConfidence = "medium";
  if (projectedPayoffStatus === "projected_recent") payoffConfidence = "high";
  if (projectedPayoffStatus === "projected_lifetime") payoffConfidence = "low";

  return {
    capital_recovery_rate_monthly: roundMoney(lifetimeDailyRecovery * 30),
    projected_recovery_rate_monthly: roundMoney(chosenDailyRecovery * 30),
    projected_payoff_days: projectedDays,
    projected_payoff_date: anchor.toISOString(),
    projected_payoff_status: projectedPayoffStatus,
    payoff_confidence: payoffConfidence,
  };
}

async function getVehicleMetrics(rangeKey = "30d") {
  const { key, startDate, endDate } = getDateRange(rangeKey);
  await ensureVehicleRuntimeSchema();
  await ensureVehicleAliasesTable();
  const client = await pool.connect();

  try {
    const vehicles = await fetchActiveVehicles(client);
    const trips = await fetchTripsForVehicles(client, startDate, endDate);
    const expenses = await fetchExpensesForVehicles(client, startDate, endDate);
    const previousRange = getPreviousDateRange(startDate, endDate);
    const previousExpenses = previousRange.startDate
      ? await fetchExpensesForVehicles(
          client,
          previousRange.startDate,
          previousRange.endDate
        )
      : [];
    const previousTrips = previousRange.startDate
      ? await fetchTripsForVehicles(
          client,
          previousRange.startDate,
          previousRange.endDate
        )
      : [];
    const tollExposureRows = await fetchTollExposureForVehicles(
      client,
      startDate,
      endDate
    );
    const odometerAnchors = await fetchVehicleOdometerAnchors(
      client,
      startDate,
      endDate
    );
    const previousOdometerAnchors = previousRange.startDate
      ? await fetchVehicleOdometerAnchors(
          client,
          previousRange.startDate,
          previousRange.endDate
        )
      : [];
    const capitalMetricsRows = await getCapitalMetricsByVehicle(client);
    const latestFmvEstimates = await getLatestVehicleFmvEstimates(client);
    const offTripAuditReviews = await fetchOffTripAuditReviews(client);
    const automaticOffTripReviewMap = await fetchAutomaticOffTripReviewMap(
      client,
      vehicles,
      trips,
      endDate
    );
    const allRangeStart =
      startDate ||
      [
        ...vehicles.map((vehicle) => vehicle.onboarding_date),
        ...trips.map((trip) => trip.trip_start),
        ...expenses.map((expense) => expense.date),
      ]
        .map((value) => (value ? new Date(value) : null))
        .filter((date) => date && !Number.isNaN(date.getTime()))
        .sort((a, b) => a.getTime() - b.getTime())[0] ||
      endDate;
    const periodDays = Math.max(1, getCalendarDaysInRange(allRangeStart, endDate));

    const odometerMap = toMapBy(odometerAnchors, (row) =>
      String(row.vehicle_id)
    );
    const capitalMetricsMap = toMapBy(capitalMetricsRows, (row) =>
      String(row.vehicle_id)
    );
    const tollExposureMap = toMapBy(tollExposureRows, (row) =>
      String(row.vehicle_id)
    );
    const latestFmvMap = new Map(
      latestFmvEstimates
        .map((row) => [String(row?.vehicle?.vin || row?.vehicle_vin || ""), row])
        .filter(([key]) => key)
    );

    const tripIdToVehicleId = new Map();
    const maps = buildTripVehicleKeyMaps(vehicles);

    const vehicleTrips = new Map();
    const vehicleMetrics = new Map();

    for (const vehicle of vehicles) {
      const vehicleId = String(vehicle.id);
      vehicleTrips.set(vehicleId, []);

      const anchor = odometerMap.get(vehicleId) || {};
      const resolvedStart = resolveAnchorStart(anchor, startDate);
      const resolvedEnd =
        anchor?.end_odometer != null ? toNumber(anchor.end_odometer) : null;

      let totalMiles = 0;
      let mileageConfidence = "low";

      if (
        resolvedStart.odometer != null &&
        resolvedEnd != null &&
        resolvedEnd >= resolvedStart.odometer
      ) {
        totalMiles = resolvedEnd - resolvedStart.odometer;

        if (resolvedStart.source === "before_range") {
          mileageConfidence = "high";
        } else if (resolvedStart.source === "in_range") {
          mileageConfidence = "medium";
        }
      }

      const capital = capitalMetricsMap.get(vehicleId) || {};

      const onboardingDate = vehicle.onboarding_date || capital.onboarding_date;

      vehicleMetrics.set(vehicleId, {
        vehicle_id: vehicleId,
        nickname: vehicle.nickname,
        vin: vehicle.vin,
        turo_vehicle_id: vehicle.turo_vehicle_id,
        trip_eligible: vehicle.trip_eligible !== false,
        tripEligible: vehicle.trip_eligible !== false,
        current_odometer: vehicle.current_odometer_miles,

        onboarding_date: onboardingDate,
        days_active: getDaysActive(onboardingDate),
        acquisition_cost: roundMoney(vehicle.acquisition_cost || 0),

        onboarding_expenses: roundMoney(toNumber(capital.onboarding_expenses)),
        capital_basis: roundMoney(toNumber(capital.capital_basis)),
        capital_recovered: roundMoney(toNumber(capital.capital_recovered)),
        capital_recovered_trip_count: Number(
          capital.capital_recovered_trip_count || 0
        ),
        capital_booked_future: roundMoney(toNumber(capital.capital_booked_future)),
        capital_booked_future_trip_count: Number(
          capital.capital_booked_future_trip_count || 0
        ),
        capital_booked_future_first_trip_start:
          capital.capital_booked_future_first_trip_start || null,
        capital_booked_future_last_trip_end:
          capital.capital_booked_future_last_trip_end || null,
        capital_remaining: roundMoney(toNumber(capital.capital_remaining)),
        capital_remaining_after_booked: roundMoney(
          toNumber(capital.capital_remaining_after_booked)
        ),
        capital_recovery_pct: roundNumber(
          toNumber(capital.capital_recovery_pct),
          1
        ),
        capital_status: String(capital.capital_status || "no_basis"),

        capital_recovery_rate_monthly: 0,
        projected_recovery_rate_monthly: 0,
        projected_payoff_days: null,
        projected_payoff_date: null,
        projected_payoff_status: "no_basis",
        payoff_confidence: "none",

        trip_income: 0,
        fuel_reimbursement_income: 0,
        toll_revenue_income: 0,
        other_income: 0,
        direct_expenses: 0,
        general_expenses: 0,
        shared_expenses: 0,
        apportioned_expenses: 0,
        total_expenses: 0,
        operating_run_rate_expenses: 0,
        operating_run_rate_daily: 0,
        operating_run_rate_period_days: periodDays,
        operating_expense_per_mile: 0,
        operating_expense_per_mile_basis: "missing",
        net_profit: 0,
        trip_count_overlapping: 0,
        trip_count_prorated: 0,
        booked_vehicle_days: 0,
        calendar_days_available: 0,
        income_per_overlapping_trip: 0,
        income_per_prorated_trip: 0,
        income_per_booked_day: 0,
        revenue_per_booked_day: 0,
        revenue_per_mile: 0,
        revenue_per_mile_basis: "missing",
        profit_per_mile: 0,
        profit_per_mile_basis: "missing",
        expense_per_trip_mile: 0,
        expense_per_trip_mile_basis: "missing",
        trip_miles: 0,
        total_miles: totalMiles,
        off_trip_miles: 0,
        accounted_off_trip_miles: 0,
        unaccounted_off_trip_miles: 0,
        unaccounted_miles: 0,
        unallocated_miles: 0,
        has_open_trip_at_range_end: false,
        mileage_confidence: mileageConfidence,
        tolls_recovered: 0,
        tolls_attributed_outstanding: 0,
        tolls_unattributed: 0,
        tolls_paid: 0,
        toll_charge_count: 0,
        toll_charge_total: 0,
        unresolved_toll_charge_count: 0,
        unresolved_toll_charge_total: 0,
        fmv_estimate_low: null,
        fmv_estimate_mid: null,
        fmv_estimate_high: null,
        fmv_estimated_at: null,
        fmv_confidence: null,
        fmv_previous_mid: null,
        fmv_previous_estimated_at: null,
        fmv_change: null,
      });
    }

    for (const trip of trips) {
      const vehicleId = resolveTripVehicleId(trip, maps);
      if (!vehicleId) continue;

      tripIdToVehicleId.set(String(trip.id), vehicleId);

      if (!vehicleTrips.has(vehicleId)) {
        vehicleTrips.set(vehicleId, []);
      }

      vehicleTrips.get(vehicleId).push(applyMileageBaseline(
        trip, odometerMap.get(vehicleId)?.first_trip_start_odometer
      ));
    }

    for (const vehicle of vehicles) {
      const vehicleId = String(vehicle.id);
      const metrics = vehicleMetrics.get(vehicleId);
      const latestFmv = latestFmvMap.get(String(vehicle.vin || ""));
      const tollExposure = tollExposureMap.get(vehicleId) || {};
      const tripsForVehicle = vehicleTrips.get(vehicleId) || [];
      const closedTripMileage = calculateTripOffTripMiles(tripsForVehicle);
      const auditedOffTripMileage = calculateAccountedOffTripMiles(
        tripsForVehicle,
        endDate,
        offTripAuditReviews,
        vehicleId,
        automaticOffTripReviewMap
      );

      metrics.toll_charge_count = Number(tollExposure.toll_charge_count || 0);
      metrics.toll_charge_total = roundMoney(tollExposure.toll_charge_total);
      metrics.unresolved_toll_charge_count = Number(
        tollExposure.unresolved_toll_charge_count || 0
      );
      metrics.unresolved_toll_charge_total = roundMoney(
        tollExposure.unresolved_toll_charge_total
      );
      
      const openTripAtRangeEnd = hasOpenTripAtRangeEnd(tripsForVehicle, endDate);
      metrics.has_open_trip_at_range_end = openTripAtRangeEnd;
      metrics.closed_trip_mileage_count = closedTripMileage.closedTripCount;
      metrics.closed_trip_mileage_skipped_count =
        closedTripMileage.skippedClosedTripCount;
      metrics.closed_trip_mileage_total = roundNumber(
        closedTripMileage.totalMiles,
        1
      );
      metrics.closed_trip_recorded_miles = roundNumber(
        closedTripMileage.tripMiles,
        1
      );
      metrics.closed_trip_mileage_confidence = closedTripMileage.confidence;
      metrics.closed_trip_off_trip_miles = roundNumber(
        closedTripMileage.offTripMiles,
        1
      );
      metrics.accounted_off_trip_miles = roundNumber(
        auditedOffTripMileage.accountedOffTripMiles,
        1
      );
      metrics.unaccounted_off_trip_miles = roundNumber(
        auditedOffTripMileage.unaccountedOffTripMiles,
        1
      );
      metrics.first_trip_start_odometer =
        closedTripMileage.firstTripStartOdometer;
      metrics.last_closed_trip_end_odometer =
        closedTripMileage.lastClosedTripEndOdometer;
      metrics.trip_count_overlapping = tripsForVehicle.length;

      metrics.trip_count_prorated = tripsForVehicle.reduce(
        (sum, trip) => sum + getTripProratedCount(trip, startDate, endDate),
        0
      );

      metrics.trip_income = roundMoney(
        tripsForVehicle.reduce(
          (sum, trip) => sum + getTripProratedAmount(trip, startDate, endDate),
          0
        )
      );

      metrics.fuel_reimbursement_income = roundMoney(
        tripsForVehicle.reduce(
          (sum, trip) =>
            sum + getTripFuelReimbursementValue(trip, startDate, endDate),
          0
        )
      );

      metrics.toll_revenue_income = roundMoney(
        tripsForVehicle.reduce(
          (sum, trip) =>
            sum + getTripRecognizedTollRevenueValue(trip, startDate, endDate),
          0
        )
      );

      metrics.other_income = roundMoney(
        toNumber(metrics.fuel_reimbursement_income) +
          toNumber(metrics.toll_revenue_income)
      );

      metrics.booked_vehicle_days = tripsForVehicle.reduce(
        (sum, trip) =>
          sum +
          getOverlapDays(trip.trip_start, trip.trip_end, startDate, endDate),
        0
      );

      metrics.calendar_days_available = getVehicleAvailabilityDays({
        tripsForVehicle,
        onboardingDate: metrics.onboarding_date,
        rangeStart: startDate,
        rangeEnd: endDate,
      });

      const tripMileage = tripsForVehicle.map((trip) => getTripMileageInRange(
        trip, odometerMap.get(vehicleId), startDate, endDate
      ));
      metrics.trip_miles = tripMileage.reduce((sum, result) => sum + result.miles, 0);
      metrics.trip_mileage_estimated = tripMileage.some((result) => result.estimated);
      metrics.trip_mileage_missing_count = tripMileage.filter((result) => result.missing).length;
      if (metrics.trip_mileage_missing_count > 0) {
        metrics.mileage_confidence = "low";
      } else if (metrics.trip_mileage_estimated && metrics.mileage_confidence === "high") {
        metrics.mileage_confidence = "medium";
      }

      const minimumKnownMiles =
        toNumber(metrics.trip_miles) + toNumber(metrics.closed_trip_off_trip_miles);
      if (minimumKnownMiles > toNumber(metrics.total_miles)) {
        metrics.total_miles = roundNumber(minimumKnownMiles, 1);
        if (String(metrics.mileage_confidence).toLowerCase() === "high") {
          metrics.mileage_confidence = "medium";
        }
      }

      metrics.tolls_recovered = roundMoney(
        tripsForVehicle.reduce((sum, trip) => {
          if (!isTripTollRecovered(trip)) return sum;

          return (
            sum +
            getTripProratedValue(
              trip.toll_total,
              trip.trip_start,
              trip.trip_end,
              startDate,
              endDate
            )
          );
        }, 0)
      );

      metrics.tolls_attributed_outstanding = roundMoney(
        tripsForVehicle.reduce((sum, trip) => {
          if (!isTripTollAttributedOutstanding(trip)) return sum;

          return sum + toNumber(trip.toll_total);
        }, 0)
      );

      if (metrics.total_miles <= 0 && metrics.trip_miles > 0) {
        metrics.mileage_confidence = "medium";
      }
    }

    const sharedAllocationMetrics = Array.from(vehicleMetrics.values()).filter(
      (metrics) => metrics?.trip_eligible !== false && metrics?.tripEligible !== false
    );
    const activeVehicleCount = sharedAllocationMetrics.length || 1;

    let totalFleetMiles = 0;
    let totalFleetTripMiles = 0;

    for (const metrics of sharedAllocationMetrics) {
      totalFleetMiles += toNumber(metrics.total_miles);
      totalFleetTripMiles += toNumber(metrics.trip_miles);
    }

    const apportionedBase =
      totalFleetMiles > 0 ? totalFleetMiles : totalFleetTripMiles;

    for (const expense of expenses) {
      const total = getExpenseTotal(expense);
      const scope = String(expense.expense_scope || "direct").toLowerCase();
      const includeInRunRate = !isCapitalLayoutExpense(expense);

      let resolvedVehicleId =
        expense.vehicle_id != null ? String(expense.vehicle_id) : null;

      if (
        !resolvedVehicleId &&
        expense.trip_id &&
        tripIdToVehicleId.has(String(expense.trip_id))
      ) {
        resolvedVehicleId = tripIdToVehicleId.get(String(expense.trip_id));
      }

      if (scope === "direct") {
        if (resolvedVehicleId && vehicleMetrics.has(resolvedVehicleId)) {
          const metrics = vehicleMetrics.get(resolvedVehicleId);

          metrics.direct_expenses += total;
          if (includeInRunRate) {
            metrics.operating_run_rate_expenses += total;
          }

          if (
            String(expense.category || "").toLowerCase() === "tolls" ||
            String(expense.vendor || "").toLowerCase().includes("hctra")
          ) {
            metrics.tolls_paid += total;
          }
        }

        continue;
      }

      if (scope === "general" || scope === "shared") {
        const evenShare = total / activeVehicleCount;

        for (const metrics of sharedAllocationMetrics) {
          if (scope === "shared") {
            metrics.shared_expenses += evenShare;
          } else {
            metrics.general_expenses += evenShare;
          }
          if (includeInRunRate) {
            metrics.operating_run_rate_expenses += evenShare;
          }

          if (
            String(expense.category || "").toLowerCase() === "tolls" ||
            String(expense.vendor || "").toLowerCase().includes("hctra")
          ) {
            metrics.tolls_paid += evenShare;
          }
        }
        continue;
      }

      if (scope === "apportioned") {
        const useMiles = apportionedBase > 0;

        for (const metrics of sharedAllocationMetrics) {
          const basisMiles =
            totalFleetMiles > 0
              ? metrics.mileage_confidence === "high" ||
                metrics.mileage_confidence === "medium"
                ? toNumber(metrics.total_miles)
                : 0
              : toNumber(metrics.trip_miles);

          const share = useMiles
            ? safeDivide(basisMiles, apportionedBase, 0)
            : safeDivide(1, activeVehicleCount, 0);

          metrics.apportioned_expenses += total * share;
          if (includeInRunRate) {
            metrics.operating_run_rate_expenses += total * share;
          }

          if (
            String(expense.category || "").toLowerCase() === "tolls" ||
            String(expense.vendor || "").toLowerCase().includes("hctra")
          ) {
            metrics.tolls_paid += total * share;
          }
        }
      }
    }

    const responseVehicles = [];

    for (const vehicle of vehicles) {
      const vehicleId = String(vehicle.id);
      const metrics = vehicleMetrics.get(vehicleId);
      const latestFmv = latestFmvMap.get(String(vehicle.vin || ""));

      metrics.acquisition_cost = roundMoney(metrics.acquisition_cost);
      metrics.onboarding_expenses = roundMoney(metrics.onboarding_expenses);
      metrics.capital_basis = roundMoney(metrics.capital_basis);
      metrics.capital_recovered = roundMoney(metrics.capital_recovered);
      metrics.capital_booked_future = roundMoney(metrics.capital_booked_future);
      metrics.capital_remaining = roundMoney(metrics.capital_remaining);
      metrics.capital_remaining_after_booked = roundMoney(
        metrics.capital_remaining_after_booked
      );
      metrics.capital_recovery_pct = roundNumber(
        metrics.capital_recovery_pct,
        1
      );

      metrics.direct_expenses = roundMoney(metrics.direct_expenses);
      metrics.general_expenses = roundMoney(metrics.general_expenses);
      metrics.shared_expenses = roundMoney(metrics.shared_expenses);
      metrics.apportioned_expenses = roundMoney(metrics.apportioned_expenses);

      metrics.total_expenses = roundMoney(
        toNumber(metrics.direct_expenses) +
          toNumber(metrics.general_expenses) +
          toNumber(metrics.shared_expenses) +
          toNumber(metrics.apportioned_expenses)
      );
      metrics.operating_run_rate_expenses = roundMoney(
        metrics.operating_run_rate_expenses
      );
      metrics.operating_run_rate_daily = roundMoney(
        safeDivide(metrics.operating_run_rate_expenses, periodDays)
      );

      const operatingExpenseMiles =
        toNumber(metrics.total_miles) > 0 ? toNumber(metrics.total_miles) : 0;
      metrics.operating_expense_per_mile = roundMoney(
        safeDivide(metrics.operating_run_rate_expenses, operatingExpenseMiles)
      );
      metrics.operating_expense_per_mile_basis =
        toNumber(metrics.total_miles) > 0
          ? "total_miles"
          : "missing";

      metrics.net_profit = roundMoney(
        toNumber(metrics.trip_income) +
          toNumber(metrics.other_income) -
          toNumber(metrics.total_expenses)
      );
      metrics.revenue_total = roundMoney(
        toNumber(metrics.trip_income) + toNumber(metrics.other_income)
      );

      metrics.trip_count_prorated = roundNumber(metrics.trip_count_prorated, 2);

      metrics.income_per_overlapping_trip = roundMoney(
        safeDivide(metrics.trip_income, metrics.trip_count_overlapping)
      );

      metrics.income_per_prorated_trip = roundMoney(
        safeDivide(metrics.trip_income, metrics.trip_count_prorated)
      );

      metrics.income_per_booked_day = roundMoney(
        safeDivide(metrics.trip_income, metrics.booked_vehicle_days)
      );

      metrics.revenue_per_booked_day = roundMoney(
        safeDivide(metrics.revenue_total, metrics.booked_vehicle_days)
      );

      const revenueMiles =
        toNumber(metrics.trip_miles) > 0 ? toNumber(metrics.trip_miles) : 0;

      metrics.revenue_per_mile = roundMoney(
        safeDivide(metrics.revenue_total, revenueMiles)
      );
      metrics.revenue_per_mile_basis =
        toNumber(metrics.trip_miles) > 0
          ? "trip_miles"
          : "missing";
      metrics.profit_per_mile = roundMoney(
        safeDivide(metrics.net_profit, revenueMiles)
      );
      metrics.profit_per_mile_basis =
        toNumber(metrics.trip_miles) > 0
          ? "trip_miles"
          : "missing";
      metrics.expense_per_trip_mile = roundMoney(
        safeDivide(metrics.total_expenses, revenueMiles)
      );
      metrics.expense_per_trip_mile_basis =
        toNumber(metrics.trip_miles) > 0
          ? "trip_miles"
          : "missing";

      const unaccountedMiles = clampNonNegative(
        metrics.unaccounted_off_trip_miles
      );

      metrics.unaccounted_miles = roundNumber(unaccountedMiles, 1);
      metrics.unallocated_miles = metrics.unaccounted_miles;
      metrics.off_trip_miles = roundNumber(metrics.closed_trip_off_trip_miles, 1);

      if (
        metrics.closed_trip_mileage_confidence === "missing" &&
        String(metrics.mileage_confidence).toLowerCase() === "high"
      ) {
        metrics.mileage_confidence = "medium";
      }

      metrics.tolls_paid = roundMoney(metrics.tolls_paid);

      metrics.tolls_unattributed = roundMoney(
        Math.max(
          0,
          toNumber(metrics.tolls_paid) -
            toNumber(metrics.tolls_recovered) -
            toNumber(metrics.tolls_attributed_outstanding)
        )
      );

      const payoffProjection = projectPayoff({
        capitalBasis: metrics.capital_basis,
        capitalRecovered: metrics.capital_recovered,
        capitalRemaining: metrics.capital_remaining,
        capitalBookedFuture: metrics.capital_booked_future,
        capitalRemainingAfterBooked: metrics.capital_remaining_after_booked,
        capitalBookedFutureLastTripEnd: metrics.capital_booked_future_last_trip_end,
        tripIncome: metrics.trip_income,
        tripCountOverlapping: metrics.trip_count_overlapping,
        startDate,
        endDate,
        onboardingDate: metrics.onboarding_date,
      });

      metrics.payoff_confidence = payoffProjection.payoff_confidence;
      metrics.capital_recovery_rate_monthly = roundMoney(
        payoffProjection.capital_recovery_rate_monthly
      );
      metrics.projected_recovery_rate_monthly = roundMoney(
        payoffProjection.projected_recovery_rate_monthly
      );
      metrics.projected_payoff_days = payoffProjection.projected_payoff_days;
      metrics.projected_payoff_date = payoffProjection.projected_payoff_date;
      metrics.projected_payoff_status =
        payoffProjection.projected_payoff_status;

      metrics.fmv_estimate_low =
        latestFmv?.estimate_low == null
          ? null
          : roundMoney(latestFmv.estimate_low);
      metrics.fmv_estimate_mid =
        latestFmv?.estimate_mid == null
          ? null
          : roundMoney(latestFmv.estimate_mid);
      metrics.fmv_estimate_high =
        latestFmv?.estimate_high == null
          ? null
          : roundMoney(latestFmv.estimate_high);
      metrics.fmv_estimated_at = latestFmv?.estimated_at || null;
      metrics.fmv_confidence = latestFmv?.confidence || null;
      metrics.fmv_previous_mid =
        latestFmv?.previous_estimate_mid == null
          ? null
          : roundMoney(latestFmv.previous_estimate_mid);
      metrics.fmv_previous_estimated_at =
        latestFmv?.previous_estimated_at || null;
      metrics.fmv_change =
        latestFmv?.estimate_change == null
          ? null
          : roundMoney(latestFmv.estimate_change);

      responseVehicles.push(metrics);
    }

    responseVehicles.sort((a, b) => {
      if (b.net_profit !== a.net_profit) return b.net_profit - a.net_profit;
      return String(a.nickname || "").localeCompare(String(b.nickname || ""));
    });

    const runRateExpenses = responseVehicles.reduce(
      (sum, item) => sum + toNumber(item.operating_run_rate_expenses),
      0
    );
    const runRateMiles = responseVehicles.reduce((sum, item) => {
      const basis = String(item?.operating_expense_per_mile_basis || "").toLowerCase();
      if (basis === "total_miles") return sum + toNumber(item.total_miles);
      return sum;
    }, 0);
    const runRateDaily = safeDivide(runRateExpenses, periodDays);
    const previousPeriodDays = previousRange.startDate
      ? Math.max(
          1,
          getCalendarDaysInRange(previousRange.startDate, previousRange.endDate)
        )
      : 0;
    const previousRunRateExpenses = getOperatingExpenseTotal(previousExpenses);
    const previousRunRateDaily = previousPeriodDays
      ? safeDivide(previousRunRateExpenses, previousPeriodDays)
      : 0;
    const previousRunRateMiles = previousRange.startDate
      ? calculateFleetOperatingMileageBasis({
          vehicles,
          trips: previousTrips,
          odometerAnchors: previousOdometerAnchors,
          startDate: previousRange.startDate,
          endDate: previousRange.endDate,
        })
      : 0;
    const previousExpensePerMile = safeDivide(
      previousRunRateExpenses,
      previousRunRateMiles
    );
    const expensePerMile = safeDivide(runRateExpenses, runRateMiles);

    return {
      range: key,
      summary: {
        period_days: periodDays,
        operating_run_rate_expenses: roundMoney(runRateExpenses),
        operating_run_rate_daily: roundMoney(runRateDaily),
        operating_expense_per_mile: roundMoney(expensePerMile),
        operating_expense_per_mile_basis:
          runRateMiles > 0 ? "vehicle_miles" : "missing",
        operating_expense_per_mile_miles: roundNumber(runRateMiles, 1),
        previous_operating_expense_per_mile: roundMoney(previousExpensePerMile),
        operating_expense_per_mile_delta: roundMoney(
          expensePerMile - previousExpensePerMile
        ),
        previous_operating_run_rate_daily: roundMoney(previousRunRateDaily),
        operating_run_rate_daily_delta: roundMoney(
          runRateDaily - previousRunRateDaily
        ),
        operating_run_rate_daily_per_vehicle: roundMoney(
          safeDivide(runRateDaily, responseVehicles.length)
        ),
        operating_run_rate_vehicle_count: responseVehicles.length,
        excludes_capital_layout: true,
      },
      vehicles: responseVehicles,
    };
  } finally {
    client.release();
  }
}

async function getOffTripMileageAudit(rangeKey = "30d") {
  const { key, startDate, endDate } = getDateRange(rangeKey);
  await ensureVehicleRuntimeSchema();
  await ensureVehicleAliasesTable();
  const client = await pool.connect();

  try {
    const [vehicles, trips] = await Promise.all([
      fetchActiveVehicles(client),
      fetchTripsForVehicles(client, startDate, endDate, {
        includeObdSuggestions: true,
      }),
    ]);
    const reviewMap = await fetchOffTripAuditReviews(client);
    const automaticOffTripReviewMap = await fetchAutomaticOffTripReviewMap(
      client,
      vehicles,
      trips,
      endDate
    );

    const maps = buildTripVehicleKeyMaps(vehicles);
    const vehicleTrips = new Map();

    for (const trip of trips) {
      const vehicleId = resolveTripVehicleId(trip, maps);
      if (!vehicleId) continue;

      if (!vehicleTrips.has(vehicleId)) {
        vehicleTrips.set(vehicleId, []);
      }

      vehicleTrips.get(vehicleId).push(trip);
    }

    const rows = [];
    const rowsSkipped = [];
    const vehiclesWithSegments = [];

    for (const vehicle of vehicles) {
      const vehicleId = String(vehicle.id);
      const tripsForVehicle = vehicleTrips.get(vehicleId) || [];
      const audit = calculateTripOffTripAudit(tripsForVehicle, endDate);
      const segments = audit.segments;
      const skippedTrips = audit.skippedTrips;
      const totalMiles = segments.reduce(
        (sum, segment) => sum + Number(segment?.off_trip_miles ?? 0),
        0
      );

      if (!segments.length && !skippedTrips.length) continue;

      const vehicleLabel = [vehicle.year, vehicle.make, vehicle.model]
        .filter(Boolean)
        .join(" ");

      vehiclesWithSegments.push({
        vehicle_id: vehicle.id,
        vin: vehicle.vin,
        nickname: vehicle.nickname,
        label: vehicleLabel || vehicle.nickname || vehicle.vin,
        segment_count: segments.length,
        skipped_trip_count: skippedTrips.length,
        off_trip_miles: roundNumber(totalMiles, 1),
      });

      for (const segment of segments) {
        rows.push({
          vehicle_id: vehicle.id,
          vin: vehicle.vin,
          nickname: vehicle.nickname,
          vehicle_label: vehicleLabel || vehicle.nickname || vehicle.vin,
          ...segment,
        });
      }

      for (const skippedTrip of skippedTrips) {
        rowsSkipped.push({
          vehicle_id: vehicle.id,
          vin: vehicle.vin,
          nickname: vehicle.nickname,
          vehicle_label: vehicleLabel || vehicle.nickname || vehicle.vin,
          ...skippedTrip,
        });
      }
    }

    const reviewedRows = rows.map((row) =>
      applyAutomaticOffTripReview(
        applyAuditReview(row, reviewMap, buildSegmentAuditKey),
        automaticOffTripReviewMap
      )
    );
    const reviewedSkippedRows = rowsSkipped.map((row) =>
      applyAuditReview(row, reviewMap, buildSkippedTripAuditKey)
    );

    reviewedRows.sort((a, b) => {
      if (Boolean(a.is_reviewed) !== Boolean(b.is_reviewed)) {
        return a.is_reviewed ? 1 : -1;
      }

      const milesDiff =
        Number(b?.off_trip_miles ?? 0) - Number(a?.off_trip_miles ?? 0);
      if (milesDiff !== 0) return milesDiff;

      const aStart = a.next_trip_start ? new Date(a.next_trip_start).getTime() : 0;
      const bStart = b.next_trip_start ? new Date(b.next_trip_start).getTime() : 0;
      if (aStart !== bStart) return bStart - aStart;

      return String(a.nickname || "").localeCompare(String(b.nickname || ""));
    });

    reviewedSkippedRows.sort((a, b) => {
      if (Boolean(a.is_reviewed) !== Boolean(b.is_reviewed)) {
        return a.is_reviewed ? 1 : -1;
      }

      const aStart = a.trip_start ? new Date(a.trip_start).getTime() : 0;
      const bStart = b.trip_start ? new Date(b.trip_start).getTime() : 0;
      if (aStart !== bStart) return bStart - aStart;

      return String(a.nickname || "").localeCompare(String(b.nickname || ""));
    });

    vehiclesWithSegments.sort((a, b) => {
      if (b.off_trip_miles !== a.off_trip_miles) {
        return b.off_trip_miles - a.off_trip_miles;
      }
      return String(a.nickname || "").localeCompare(String(b.nickname || ""));
    });

    const reviewedTotalsByVehicle = new Map();
    for (const row of reviewedRows) {
      const vehicleId = String(row.vehicle_id);
      reviewedTotalsByVehicle.set(
        vehicleId,
        (reviewedTotalsByVehicle.get(vehicleId) || 0) +
          Number(row.off_trip_miles ?? 0)
      );
    }

    const reviewedVehicles = vehiclesWithSegments
      .map((vehicle) => ({
        ...vehicle,
        off_trip_miles: roundNumber(
          reviewedTotalsByVehicle.get(String(vehicle.vehicle_id)) || 0,
          1
        ),
      }))
      .sort((a, b) => {
        if (b.off_trip_miles !== a.off_trip_miles) {
          return b.off_trip_miles - a.off_trip_miles;
        }
        return String(a.nickname || "").localeCompare(String(b.nickname || ""));
      });

    const accountedRows = reviewedRows.filter(isAccountedOffTripReview);
    const unaccountedRows = reviewedRows.filter(
      (row) => !isAccountedOffTripReview(row)
    );

    return {
      range: key,
      generated_at: new Date().toISOString(),
      summary: {
        total_off_trip_miles: roundNumber(
          reviewedRows.reduce((sum, row) => sum + Number(row?.off_trip_miles ?? 0), 0),
          1
        ),
        accounted_off_trip_miles: roundNumber(
          accountedRows.reduce(
            (sum, row) => sum + Number(row?.off_trip_miles ?? 0),
            0
          ),
          1
        ),
        unaccounted_off_trip_miles: roundNumber(
          unaccountedRows.reduce(
            (sum, row) => sum + Number(row?.off_trip_miles ?? 0),
            0
          ),
          1
        ),
        segment_count: reviewedRows.length,
        skipped_trip_count: reviewedSkippedRows.length,
        reviewed_count:
          reviewedRows.filter((row) => row.is_reviewed).length +
          reviewedSkippedRows.filter((row) => row.is_reviewed).length,
        vehicle_count: vehiclesWithSegments.length,
      },
      vehicles: reviewedVehicles,
      segments: reviewedRows,
      skipped_trips: reviewedSkippedRows,
    };
  } finally {
    client.release();
  }
}

async function getVehicleFinancialDetail(vehicleIdInput, rangeKey = "30d") {
  const targetVehicleId = String(vehicleIdInput || "").trim();
  const { startDate, endDate, key } = getDateRange(rangeKey);
  await ensureVehicleRuntimeSchema();
  await ensureVehicleAliasesTable();
  const vehicleMetricsPayload = await getVehicleMetrics(rangeKey);
  const client = await pool.connect();

  try {
    const [vehicles, trips, expenses] = await Promise.all([
      fetchActiveVehicles(client),
      fetchTripsForVehicles(client, startDate, endDate),
      fetchExpensesForVehicles(client, startDate, endDate),
    ]);
    const vehicleMetrics = Array.isArray(vehicleMetricsPayload?.vehicles)
      ? vehicleMetricsPayload.vehicles
      : [];

    const vehicle = vehicles.find((item) => String(item.id) === targetVehicleId);
    if (!vehicle) {
      const err = new Error(`Vehicle ${targetVehicleId} not found`);
      err.statusCode = 404;
      throw err;
    }

    const metric = vehicleMetrics.find(
      (item) => String(item.vehicle_id) === targetVehicleId
    );

    const maps = buildTripVehicleKeyMaps(vehicles);
    const tripIdToVehicleId = new Map();
    const tripsForVehicle = [];

    for (const trip of trips) {
      const resolvedVehicleId = resolveTripVehicleId(trip, maps);
      if (!resolvedVehicleId) continue;
      tripIdToVehicleId.set(String(trip.id), resolvedVehicleId);
      if (resolvedVehicleId === targetVehicleId) {
        tripsForVehicle.push(trip);
      }
    }

    const sharedAllocationMetrics = vehicleMetrics.filter(
      (item) => item?.trip_eligible !== false && item?.tripEligible !== false
    );
    const targetParticipatesInSharedAllocation =
      metric?.trip_eligible !== false && metric?.tripEligible !== false;
    const activeVehicleCount = Math.max(1, sharedAllocationMetrics.length);
    const totalFleetMiles = sharedAllocationMetrics.reduce(
      (sum, item) => sum + toNumber(item?.total_miles),
      0
    );
    const totalFleetTripMiles = sharedAllocationMetrics.reduce(
      (sum, item) => sum + toNumber(item?.trip_miles),
      0
    );
    const apportionedBase =
      totalFleetMiles > 0 ? totalFleetMiles : totalFleetTripMiles;
    const targetBasisMiles =
      totalFleetMiles > 0
        ? String(metric?.mileage_confidence || "").toLowerCase() === "high" ||
          String(metric?.mileage_confidence || "").toLowerCase() === "medium"
          ? toNumber(metric?.total_miles)
          : 0
        : toNumber(metric?.trip_miles);

    const tripRows = tripsForVehicle
      .map((trip) => {
        const tripIncome = roundMoney(
          getTripProratedAmount(trip, startDate, endDate)
        );
        const fuelIncome = roundMoney(
          getTripFuelReimbursementValue(trip, startDate, endDate)
        );
        const tollIncome = roundMoney(
          getTripRecognizedTollRevenueValue(trip, startDate, endDate)
        );
        const totalRevenue = roundMoney(
          toNumber(tripIncome) + toNumber(fuelIncome) + toNumber(tollIncome)
        );

        return {
          trip_id: trip.id,
          reservation_id: trip.reservation_id || null,
          guest_name: trip.guest_name || null,
          trip_start: trip.trip_start || null,
          trip_end: trip.trip_end || null,
          trip_income: tripIncome,
          fuel_reimbursement_income: fuelIncome,
          toll_revenue_income: tollIncome,
          total_revenue: totalRevenue,
        };
      })
      .sort((a, b) => {
        const aStart = a.trip_start ? new Date(a.trip_start).getTime() : 0;
        const bStart = b.trip_start ? new Date(b.trip_start).getTime() : 0;
        return bStart - aStart;
      });

    const expenseRows = expenses
      .map((expense) => {
        const totalAmount = getExpenseTotal(expense);
        const scope = String(expense.expense_scope || "direct").toLowerCase();
        let resolvedVehicleId =
          expense.vehicle_id != null ? String(expense.vehicle_id) : null;

        if (
          !resolvedVehicleId &&
          expense.trip_id &&
          tripIdToVehicleId.has(String(expense.trip_id))
        ) {
          resolvedVehicleId = tripIdToVehicleId.get(String(expense.trip_id));
        }

        let allocatedAmount = 0;

        if (scope === "direct") {
          if (resolvedVehicleId !== targetVehicleId) return null;
          allocatedAmount = totalAmount;
        } else if (scope === "general" || scope === "shared") {
          if (!targetParticipatesInSharedAllocation) return null;
          allocatedAmount = totalAmount / activeVehicleCount;
        } else if (scope === "apportioned") {
          if (!targetParticipatesInSharedAllocation) return null;
          const share =
            apportionedBase > 0
              ? safeDivide(targetBasisMiles, apportionedBase, 0)
              : safeDivide(1, activeVehicleCount, 0);
          allocatedAmount = totalAmount * share;
        } else {
          return null;
        }

        if (!(allocatedAmount > 0)) return null;

        const trip = expense.trip_id
          ? trips.find((item) => String(item.id) === String(expense.trip_id))
          : null;

        return {
          expense_id: expense.id,
          date: expense.date || null,
          vendor: expense.vendor || null,
          category: expense.category || null,
          expense_scope: scope,
          trip_id: expense.trip_id || null,
          reservation_id: trip?.reservation_id || null,
          guest_name: trip?.guest_name || null,
          total_amount: roundMoney(totalAmount),
          allocated_amount: roundMoney(allocatedAmount),
        };
      })
      .filter(Boolean)
      .sort((a, b) => {
        const aDate = a.date ? new Date(a.date).getTime() : 0;
        const bDate = b.date ? new Date(b.date).getTime() : 0;
        if (bDate !== aDate) return bDate - aDate;
        return Number(b.allocated_amount) - Number(a.allocated_amount);
      });

    return {
      range: key,
      vehicle: {
        vehicle_id: vehicle.id,
        vin: vehicle.vin,
        nickname: vehicle.nickname || null,
        year: vehicle.year || null,
        make: vehicle.make || null,
        model: vehicle.model || null,
      },
      revenue: {
        trip_income: roundMoney(metric?.trip_income),
        fuel_reimbursement_income: roundMoney(metric?.fuel_reimbursement_income),
        toll_revenue_income: roundMoney(metric?.toll_revenue_income),
        other_income: roundMoney(metric?.other_income),
        total_revenue: roundMoney(metric?.revenue_total),
        trips: tripRows,
      },
      expenses: {
        direct_expenses: roundMoney(metric?.direct_expenses),
        general_expenses: roundMoney(metric?.general_expenses),
        shared_expenses: roundMoney(metric?.shared_expenses),
        apportioned_expenses: roundMoney(metric?.apportioned_expenses),
        total_expenses: roundMoney(metric?.total_expenses),
        line_items: expenseRows,
      },
    };
  } finally {
    client.release();
  }
}

module.exports = {
  getVehicleMetrics,
  getOffTripMileageAudit,
  getVehicleFinancialDetail,
};
