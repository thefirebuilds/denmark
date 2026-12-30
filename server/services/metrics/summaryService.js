// ------------------------------------------------------------
// /server/services/metrics/summaryService.js
// Summary metrics for the top KPI cards.
// ------------------------------------------------------------

const pool = require("../../db");
const { summarizeTollInvoices, extractInvoiceId } = require("../tollInvoiceTotals");
const { getTollSettlementPolicy, settlementState, QUIET_HOURS, BUFFER_HOURS } = require('../tolls/settlementWindow');
const {
  auditGuestRatings,
  getCalendarDaysInRange,
  getDateRange,
  getExpenseTotal,
  getTripFuelReimbursementValue,
  getTripProratedAmount,
  getTripProratedCount,
  getTripProratedValue,
  getTripRecognizedTollRevenueValue,
  getTripMiles,
  getTripTotalDays,
  isCleaningExpense,
  isTollExpense,
  roundMoney,
  roundNumber,
  safeDivide,
  tripOverlapsRange,
  isTripTollAttributedOutstanding,
  getTripTollShortfall,
  isTripTollRecovered,
} = require("./metricHelpers");
const {
  getLatestVehicleFmvEstimates,
} = require("../vehicles/fmvEstimateService");
const { getTollAccountBalance } = require("./tollAccountBalanceService");
const { ensureTollAuditSchema } = require("../tolls/tollAuditService");

async function fetchTripsInRange(client, startDate, endDate) {
  const { rows } = await client.query(
    `
      SELECT
        t.id,
        t.reservation_id,
        t.guest_name,
        t.turo_vehicle_id,
        t.vehicle_name,
        v.id AS fleet_vehicle_id,
        v.nickname AS vehicle_nickname,
        v.license_plate AS vehicle_plate,
        v.is_active AS vehicle_is_active,
        v.in_service AS vehicle_in_service,
        v.trip_eligible AS vehicle_trip_eligible,
        t.trip_start,
        t.trip_end,
        t.guest_rating_received,
        t.status AS trip_status,
        t.deleted_at,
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
        t.returned_at,
        t.closed_out,
        t.closed_out_at,
        t.canceled_at,
        tf.cleaning_reimbursed,
        tf.ticket_reimbursed
      FROM trips t
      LEFT JOIN LATERAL (
        SELECT matched_vehicle.*
        FROM vehicles matched_vehicle
        WHERE (
            t.turo_vehicle_id IS NOT NULL
            AND matched_vehicle.turo_vehicle_id = t.turo_vehicle_id
          )
          OR (
            COALESCE(t.vehicle_name, '') <> ''
            AND LOWER(COALESCE(matched_vehicle.nickname, '')) = LOWER(t.vehicle_name)
          )
        ORDER BY
          (t.turo_vehicle_id IS NOT NULL AND matched_vehicle.turo_vehicle_id = t.turo_vehicle_id) DESC,
          matched_vehicle.id ASC
        LIMIT 1
      ) v ON true
      LEFT JOIN trip_financial_facts tf
        ON tf.trip_id = t.id
      WHERE t.trip_start <= $2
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

function getOccupancyVehicleKey(trip) {
  if (trip?.fleet_vehicle_id != null) return `vehicle:${trip.fleet_vehicle_id}`;
  if (trip?.turo_vehicle_id != null) return `turo:${trip.turo_vehicle_id}`;
  const name = String(trip?.vehicle_name || trip?.vehicle_nickname || "")
    .trim()
    .toLowerCase();
  return name ? `name:${name}` : null;
}

function isRentableOccupancyTrip(trip) {
  return (
    trip?.fleet_vehicle_id != null &&
    trip?.vehicle_is_active !== false &&
    trip?.vehicle_in_service !== false &&
    trip?.vehicle_trip_eligible !== false
  );
}

function getBookedVehicleDays(trips, rangeStart, rangeEnd) {
  const bookedDays = new Set();

  for (const trip of trips) {
    if (!isRentableOccupancyTrip(trip)) continue;
    const vehicleKey = getOccupancyVehicleKey(trip);
    if (!vehicleKey || !trip?.trip_start || !trip?.trip_end) continue;

    const tripStart = new Date(trip.trip_start);
    const tripEnd = new Date(trip.trip_end);
    if (Number.isNaN(tripStart.getTime()) || Number.isNaN(tripEnd.getTime())) continue;

    const start = new Date(
      Math.max(tripStart.getTime(), rangeStart?.getTime?.() ?? tripStart.getTime())
    );
    const end = new Date(
      Math.min(tripEnd.getTime(), rangeEnd?.getTime?.() ?? tripEnd.getTime())
    );
    if (end < start) continue;

    const day = new Date(start);
    day.setHours(0, 0, 0, 0);
    const lastDay = new Date(end);
    lastDay.setHours(0, 0, 0, 0);
    while (day <= lastDay) {
      bookedDays.add(`${vehicleKey}:${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`);
      day.setDate(day.getDate() + 1);
    }
  }

  return bookedDays.size;
}

async function fetchFleetCalendarDaysAvailable(client, rangeStart, rangeEnd) {
  if (!rangeStart || !rangeEnd) return 0;

  const { rows } = await client.query(`
    SELECT COALESCE(v.onboarding_date, first_trip.first_trip_start::date) AS onboarding_date
    FROM vehicles v
    LEFT JOIN LATERAL (
      SELECT MIN(t.trip_start)::date AS first_trip_start
      FROM trips t
      WHERE t.trip_start IS NOT NULL
        AND (
          (
            v.turo_vehicle_id IS NOT NULL
            AND t.turo_vehicle_id IS NOT NULL
            AND v.turo_vehicle_id = t.turo_vehicle_id
          )
          OR (
            COALESCE(v.nickname, '') <> ''
            AND COALESCE(t.vehicle_name, '') <> ''
            AND LOWER(v.nickname) = LOWER(t.vehicle_name)
          )
        )
        AND (
          t.canceled_at IS NULL
          OR COALESCE(t.amount, 0) > 0
        )
    ) first_trip ON true
    WHERE COALESCE(v.is_active, true) = true
      AND COALESCE(v.in_service, true) = true
      AND COALESCE(v.trip_eligible, true) = true
  `);

  return rows.reduce((sum, vehicle) => {
    const onboardedAt = vehicle.onboarding_date
      ? new Date(vehicle.onboarding_date)
      : null;
    const effectiveStart =
      onboardedAt && onboardedAt > rangeStart ? onboardedAt : rangeStart;

    return sum + getCalendarDaysInRange(effectiveStart, rangeEnd);
  }, 0);
}

async function fetchIncomeTransactionsInRange(client, startDate, endDate) {
  const params = [endDate];
  const dateClause = startDate
    ? `income_date >= $2::date AND income_date <= $1::date`
    : `income_date <= $1::date`;

  if (startDate) params.push(startDate);

  const { rows } = await client.query(
    `
      SELECT
        id,
        trip_id,
        amount,
        income_date,
        income_type
      FROM income_transactions
      WHERE ${dateClause}
    `,
    params
  );

  return rows;
}

async function fetchPaymentNoticesInRange(client, startDate, endDate) {
  const params = [endDate];
  const dateClause = startDate
    ? `COALESCE(message_timestamp, ingested_at) >= $2::timestamptz
        AND COALESCE(message_timestamp, ingested_at) <= $1::timestamptz`
    : `COALESCE(message_timestamp, ingested_at) <= $1::timestamptz`;

  if (startDate) params.push(startDate);

  const { rows } = await client.query(
    `
      SELECT
        id,
        reservation_id,
        amount,
        message_timestamp,
        ingested_at
      FROM messages
      WHERE message_type = 'payment_notice'
        AND amount IS NOT NULL
        AND ${dateClause}
      ORDER BY COALESCE(message_timestamp, ingested_at) ASC, id ASC
    `,
    params
  );

  return rows;
}

async function fetchExpensesInRange(client, startDate, endDate) {
  if (!startDate) {
    const { rows } = await client.query(
      `
        SELECT
          e.id,
          e.vehicle_id,
          e.vendor,
          e.price,
          e.tax,
          e.category,
          e.expense_scope,
          e.trip_id,
          e.date,
          v.nickname AS vehicle_nickname,
          t.reservation_id,
          t.guest_name
        FROM expenses e
        LEFT JOIN vehicles v ON v.id = e.vehicle_id
        LEFT JOIN trips t ON t.id = e.trip_id
        WHERE e.date <= $1::date
      `,
      [endDate]
    );

    return rows;
  }

  const { rows } = await client.query(
    `
      SELECT
        e.id,
        e.vehicle_id,
        e.vendor,
        e.price,
        e.tax,
        e.category,
        e.expense_scope,
        e.trip_id,
        e.date,
        v.nickname AS vehicle_nickname,
        t.reservation_id,
        t.guest_name
      FROM expenses e
      LEFT JOIN vehicles v ON v.id = e.vehicle_id
      LEFT JOIN trips t ON t.id = e.trip_id
      WHERE e.date >= $1::date
        AND e.date <= $2::date
    `,
    [startDate, endDate]
  );

  return rows;
}

function getNormalizedTollStatus(trip) {
  return String(trip?.toll_review_status || "")
    .trim()
    .toLowerCase();
}

function getTripTuroOutputValue(trip) {
  const tollRevenue =
    trip?.toll_charged_total != null ? trip.toll_charged_total : trip?.toll_total;

  return (
    Number(trip?.amount ?? 0) +
    Number(trip?.fuel_reimbursement_total ?? 0) +
    Number(tollRevenue ?? 0) +
    Number(trip?.cleaning_reimbursed ?? 0) +
    Number(trip?.ticket_reimbursed ?? 0)
  );
}

function getPreviousDateRange(startDate, endDate) {
  if (!startDate || !endDate) {
    return { startDate: null, endDate: null };
  }

  const start = new Date(startDate);
  const end = new Date(endDate);
  const days = getCalendarDaysInRange(start, end);
  const previousEnd = new Date(start);
  previousEnd.setDate(previousEnd.getDate() - 1);
  previousEnd.setHours(23, 59, 59, 999);

  const previousStart = new Date(previousEnd);
  previousStart.setDate(previousStart.getDate() - days + 1);
  previousStart.setHours(0, 0, 0, 0);

  return { startDate: previousStart, endDate: previousEnd };
}

function getYearOverYearDateRange(startDate, endDate) {
  if (!startDate || !endDate) {
    return { startDate: null, endDate: null };
  }

  const previousStart = new Date(startDate);
  previousStart.setFullYear(previousStart.getFullYear() - 1);
  previousStart.setHours(0, 0, 0, 0);

  const previousEnd = new Date(endDate);
  previousEnd.setFullYear(previousEnd.getFullYear() - 1);
  previousEnd.setHours(23, 59, 59, 999);

  return { startDate: previousStart, endDate: previousEnd };
}

function addDaysToDate(value, days) {
  const date = new Date(value);
  date.setDate(date.getDate() + days);
  return date;
}

function toDateKey(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function isDateInsideRange(value, startDate, endDate) {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return false;
  if (startDate && date < startDate) return false;
  if (endDate && date > endDate) return false;
  return true;
}

function buildTripScheduledTuroOutputEntries(trip, startDate, endDate) {
  const totalValue = getTripTuroOutputValue(trip);
  if (!totalValue) return [];

  const totalDays = getTripTotalDays(trip?.trip_start, trip?.trip_end);
  if (!totalDays) return [];

  const entries = [];

  function pushEntry(date, amount, label) {
    if (!isDateInsideRange(date, startDate, endDate)) return;
    entries.push({
      date: toDateKey(date),
      amount,
      trip_id: trip.id,
      reservation_id: trip.reservation_id,
      guest_name: trip.guest_name,
      vehicle_name: trip.vehicle_name || trip.vehicle_nickname,
      label,
    });
  }

  // Turo payouts are cash-timed: short trips pay after completion, while
  // longer trips can pay in weekly portions before the final closeout.
  if (totalDays <= 7) {
    pushEntry(trip?.trip_end, totalValue, "trip_end");
    return entries;
  }

  let paidDays = 0;

  while (totalDays - paidDays > 7) {
    paidDays += 7;
    const trancheDate = addDaysToDate(trip.trip_start, paidDays);
    pushEntry(trancheDate, totalValue * (7 / totalDays), `week_${paidDays / 7}`);
  }

  const remainingDays = totalDays - paidDays;
  if (remainingDays > 0) {
    pushEntry(trip?.trip_end, totalValue * (remainingDays / totalDays), "final");
  }

  return entries;
}

function getTripScheduledTuroOutputValue(trip, startDate, endDate) {
  return buildTripScheduledTuroOutputEntries(trip, startDate, endDate).reduce(
    (sum, entry) => sum + Number(entry?.amount ?? 0),
    0
  );
}

const TRIP_LENGTH_BUCKETS = [
  { key: "1_day", label: "1 day", minDays: 1, maxDays: 1 },
  { key: "2_day", label: "2 day", minDays: 2, maxDays: 2 },
  { key: "3_day", label: "3 day", minDays: 3, maxDays: 3 },
  { key: "4_day", label: "4 day", minDays: 4, maxDays: 4 },
  { key: "5_7_day", label: "5-7 days", minDays: 5, maxDays: 7 },
  { key: "7_10_day", label: "7-10 days", minDays: 8, maxDays: 10 },
  { key: "11_20_day", label: "11-20 days", minDays: 11, maxDays: 20 },
  { key: "20_plus_day", label: "20+ days", minDays: 21, maxDays: null },
];

function getTripLengthBucket(totalDays) {
  return TRIP_LENGTH_BUCKETS.find(
    (bucket) =>
      totalDays >= bucket.minDays &&
      (bucket.maxDays == null || totalDays <= bucket.maxDays)
  );
}

function buildTripLengthDistribution(trips) {
  const buckets = TRIP_LENGTH_BUCKETS.map((bucket) => ({
    key: bucket.key,
    label: bucket.label,
    min_days: bucket.minDays,
    max_days: bucket.maxDays,
    trip_count: 0,
    trip_days: 0,
    trip_income: 0,
    trip_miles: 0,
    average_trip_income: 0,
    income_per_day: 0,
    income_per_mile: 0,
    percentage: 0,
  }));
  const bucketByKey = new Map(buckets.map((bucket) => [bucket.key, bucket]));
  let totalTrips = 0;
  let totalDays = 0;
  let totalIncome = 0;

  for (const trip of trips || []) {
    const tripDays = getTripTotalDays(trip?.trip_start, trip?.trip_end);
    if (!tripDays) continue;

    const bucket = getTripLengthBucket(tripDays);
    if (!bucket) continue;

    totalTrips += 1;
    totalDays += tripDays;
    const tripIncome = getTripTuroOutputValue(trip);
    const tripMiles = getTripMiles(trip);
    totalIncome += tripIncome;
    const targetBucket = bucketByKey.get(bucket.key);
    targetBucket.trip_count += 1;
    targetBucket.trip_days += tripDays;
    targetBucket.trip_income += tripIncome;
    targetBucket.trip_miles += tripMiles;
  }

  const hydratedBuckets = buckets.map((bucket) => {
    return {
      ...bucket,
      trip_days: roundNumber(bucket.trip_days, 1),
      trip_miles: roundNumber(bucket.trip_miles, 1),
      trip_income: roundMoney(bucket.trip_income),
      average_trip_income: roundMoney(
        safeDivide(bucket.trip_income, bucket.trip_count)
      ),
      income_per_day: roundMoney(safeDivide(bucket.trip_income, bucket.trip_days)),
      income_per_mile: roundMoney(safeDivide(bucket.trip_income, bucket.trip_miles)),
      percentage: roundNumber(safeDivide(bucket.trip_count, totalTrips), 4),
    };
  });

  return {
    total_trips: totalTrips,
    trip_income: roundMoney(totalIncome),
    average_days: roundNumber(safeDivide(totalDays, totalTrips), 1),
    average_trip_income: roundMoney(safeDivide(totalIncome, totalTrips)),
    buckets: hydratedBuckets,
    top_income_buckets: hydratedBuckets
      .filter((bucket) => bucket.trip_count > 0)
      .sort((a, b) => {
        const incomeDiff =
          Number(b.income_per_day || 0) - Number(a.income_per_day || 0);
        if (incomeDiff) return incomeDiff;
        const mileDiff =
          Number(b.income_per_mile || 0) - Number(a.income_per_mile || 0);
        if (mileDiff) return mileDiff;
        return Number(b.average_trip_income || 0) - Number(a.average_trip_income || 0);
      })
      .slice(0, 3),
  };
}

function buildIncomeReconciliationBuckets(trips, incomeTransactions, startDate, endDate) {
  const buckets = new Map();

  function getBucket(dateKey) {
    if (!dateKey) return null;
    if (!buckets.has(dateKey)) {
      buckets.set(dateKey, {
        date: dateKey,
        expected: 0,
        income: 0,
        variance: 0,
        expected_count: 0,
        income_count: 0,
      });
    }
    return buckets.get(dateKey);
  }

  for (const trip of trips) {
    for (const entry of buildTripScheduledTuroOutputEntries(trip, startDate, endDate)) {
      const bucket = getBucket(entry.date);
      if (!bucket) continue;
      bucket.expected += Number(entry.amount ?? 0);
      bucket.expected_count += 1;
    }
  }

  for (const item of incomeTransactions) {
    const bucket = getBucket(toDateKey(item?.income_date));
    if (!bucket) continue;
    bucket.income += Number(item?.amount ?? 0);
    bucket.income_count += 1;
  }

  return Array.from(buckets.values())
    .map((bucket) => ({
      ...bucket,
      expected: roundMoney(bucket.expected),
      income: roundMoney(bucket.income),
      variance: roundMoney(bucket.income - bucket.expected),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function buildPaymentNoticeReconciliationBuckets(
  paymentNotices,
  incomeTransactions,
  startDate,
  endDate
) {
  const buckets = new Map();

  function getBucket(dateKey) {
    if (!dateKey) return null;
    if (!buckets.has(dateKey)) {
      buckets.set(dateKey, {
        date: dateKey,
        payment_notices: 0,
        income: 0,
        variance: 0,
        payment_notice_count: 0,
        income_count: 0,
      });
    }
    return buckets.get(dateKey);
  }

  for (const notice of paymentNotices || []) {
    const bucket = getBucket(toDateKey(notice?.message_timestamp || notice?.ingested_at));
    if (!bucket) continue;
    bucket.payment_notices += Number(notice?.amount ?? 0);
    bucket.payment_notice_count += 1;
  }

  for (const item of incomeTransactions || []) {
    const bucket = getBucket(toDateKey(item?.income_date));
    if (!bucket) continue;
    bucket.income += Number(item?.amount ?? 0);
    bucket.income_count += 1;
  }

  return Array.from(buckets.values())
    .map((bucket) => ({
      ...bucket,
      payment_notices: roundMoney(bucket.payment_notices),
      income: roundMoney(bucket.income),
      variance: roundMoney(bucket.income - bucket.payment_notices),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function getLargestIncomeReconciliationGap(buckets) {
  return (buckets || []).reduce((largest, bucket) => {
    if (!largest) return bucket;
    return Math.abs(Number(bucket.variance ?? 0)) >
      Math.abs(Number(largest.variance ?? 0))
      ? bucket
      : largest;
  }, null);
}

async function fetchTollChargesInRange(client, startDate, endDate, tripIds = null) {
  const params = [endDate];
  const dateClause = startDate
    ? `tc.trxn_at >= $2::timestamptz AND tc.trxn_at <= $1::timestamptz`
    : `tc.trxn_at <= $1::timestamptz`;

  if (startDate) params.push(startDate);
  const assignedClause = tripIds
    ? `OR tc.matched_trip_id = ANY($${params.push(tripIds)}::bigint[])`
    : "";

  const { rows } = await client.query(
    `
      SELECT
        tc.id,
        tc.source,
        tc.trxn_at,
        tc.posted_at,
        tc.created_at,
        tc.updated_at,
        tc.attributed_at,
        tc.attributed_by,
        tc.post_billing_covered_at,
        tc.amount,
        tc.license_plate,
        tc.license_state,
        tc.vehicle_nickname,
        tc.agency_name,
        tc.facility_name,
        tc.plaza_name,
        tc.lane_name,
        tc.direction,
        tc.trans_type,
        tc.match_status,
        tc.review_status,
        tc.matched_vehicle_id,
        tc.matched_trip_id,
        mv.nickname AS matched_vehicle_nickname,
        mv.license_plate AS matched_vehicle_plate,
        mv.turo_vehicle_id AS matched_vehicle_turo_id,
        mt.reservation_id AS matched_reservation_id,
        mt.guest_name AS matched_guest_name,
        mt.trip_start AS matched_trip_start,
        mt.trip_end AS matched_trip_end,
        candidate.top_trip_id AS candidate_trip_id,
        candidate.top_reservation_id AS candidate_reservation_id,
        candidate.top_guest_name AS candidate_guest_name,
        candidate.top_trip_start AS candidate_trip_start,
        candidate.top_trip_end AS candidate_trip_end,
        candidate.candidates_json AS candidate_trips_json
      FROM toll_charges tc
      LEFT JOIN vehicles mv
        ON mv.id = tc.matched_vehicle_id
      LEFT JOIN trips mt
        ON mt.id = tc.matched_trip_id
      LEFT JOIN LATERAL (
        SELECT
          candidates.candidates_json,
          candidates.candidates_json->0->>'trip_id' AS top_trip_id,
          candidates.candidates_json->0->>'reservation_id' AS top_reservation_id,
          candidates.candidates_json->0->>'guest_name' AS top_guest_name,
          candidates.candidates_json->0->>'trip_start' AS top_trip_start,
          candidates.candidates_json->0->>'trip_end' AS top_trip_end
        FROM (
          SELECT jsonb_agg(
            jsonb_build_object(
              'trip_id', ranked.id,
              'reservation_id', ranked.reservation_id,
              'guest_name', ranked.guest_name,
              'trip_start', ranked.trip_start,
              'trip_end', ranked.trip_end,
              'workflow_stage', ranked.workflow_stage,
              'hours_from_start', ranked.hours_from_start
            )
            ORDER BY ranked.in_window DESC, ranked.hours_from_start ASC, ranked.trip_start DESC
          ) AS candidates_json
          FROM (
            SELECT
              t.id,
              t.reservation_id,
              t.guest_name,
              t.trip_start,
              t.trip_end,
              t.workflow_stage,
              tc.trxn_at BETWEEN t.trip_start AND t.trip_end AS in_window,
              ABS(EXTRACT(EPOCH FROM (tc.trxn_at - t.trip_start))) / 3600.0 AS hours_from_start
            FROM trips t
            WHERE ${tripIds ? "t.id IS DISTINCT FROM tc.matched_trip_id" : "tc.matched_trip_id IS NULL"}
              AND t.turo_vehicle_id = COALESCE(mv.turo_vehicle_id, mt.turo_vehicle_id)
              AND t.deleted_at IS NULL
              AND COALESCE(lower(t.workflow_stage), '') <> 'canceled'
              AND COALESCE(lower(t.status), '') NOT IN ('canceled', 'cancelled')
              AND t.trip_start IS NOT NULL
              AND t.trip_end IS NOT NULL
              AND tc.trxn_at >= (t.trip_start - INTERVAL '24 hours')
              AND tc.trxn_at <= (t.trip_end + INTERVAL '72 hours')
            ORDER BY
              in_window DESC,
              ABS(EXTRACT(EPOCH FROM (tc.trxn_at - t.trip_start))) ASC,
              t.trip_start DESC
            LIMIT 5
          ) ranked
        ) candidates
      ) candidate ON TRUE
      WHERE (${dateClause}) ${assignedClause}
      ORDER BY tc.trxn_at DESC, tc.id DESC
    `,
    params
  );

  return rows;
}

async function fetchTollChargesForTripIds(client, tripIds) {
  const validTripIds = Array.from(
    new Set(
      (tripIds || [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0)
    )
  );

  if (!validTripIds.length) return [];

  const { rows } = await client.query(
    `
      SELECT
        tc.id,
        tc.source,
        tc.trxn_at,
        tc.posted_at,
        tc.created_at,
        tc.updated_at,
        tc.attributed_at,
        tc.attributed_by,
        tc.amount,
        tc.facility_name,
        tc.plaza_name,
        tc.review_status,
        tc.match_status,
        tc.matched_trip_id
      FROM toll_charges tc
      WHERE tc.matched_trip_id = ANY($1::bigint[])
      ORDER BY tc.trxn_at DESC, tc.id DESC
    `,
    [validTripIds]
  );

  return rows;
}

async function fetchTollInvoiceMessages(client, tripIds, reservationIds) {
  const validTripIds = Array.from(
    new Set((tripIds || []).map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0))
  );
  const validReservationIds = Array.from(
    new Set(
      (reservationIds || [])
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0)
    )
  );

  if (!validTripIds.length && !validReservationIds.length) return [];

  const params = [];
  const targetConditions = [];

  if (validTripIds.length) {
    params.push(validTripIds);
    targetConditions.push(`t.id = ANY($${params.length}::int[])`);
  }

  if (validReservationIds.length) {
    params.push(validReservationIds);
    targetConditions.push(`t.reservation_id = ANY($${params.length}::bigint[])`);
  }

  const { rows } = await client.query(
    `
      SELECT
        t.id AS trip_id,
        t.reservation_id,
        m.id AS invoice_message_id,
        m.subject,
        m.normalized_text_body,
        m.html_body,
        m.text_body,
        m.message_timestamp,
        m.created_at
      FROM trips t
      JOIN messages m ON m.trip_id = t.id
        OR (m.trip_id IS NULL AND m.reservation_id = t.reservation_id)
      WHERE m.message_type = 'reimbursement_invoice'
        AND (${targetConditions.join(" OR ")})
      ORDER BY COALESCE(m.message_timestamp, m.created_at) DESC, m.id DESC
    `,
    params
  );

  return rows;
}

async function fetchLatestTollBillingSnapshots(client, tripIds, messages) {
  const validTripIds = [...new Set(tripIds.map(Number).filter(Number.isInteger))];
  if (!validTripIds.length) return [];
  const { rows } = await client.query(
    `
      SELECT
        s.*,
        COALESCE(
          ARRAY_AGG(i.toll_charge_id) FILTER (WHERE i.toll_charge_id IS NOT NULL),
          ARRAY[]::bigint[]
        ) AS toll_charge_ids
      FROM trip_toll_billing_snapshots s
      LEFT JOIN trip_toll_billing_snapshot_items i ON i.snapshot_id = s.id
      WHERE s.trip_id = ANY($1::int[])
      GROUP BY s.id
      ORDER BY s.trip_id, s.billed_at ASC, s.id ASC
    `,
    [validTripIds]
  );
  // The first snapshot represents what was assigned when the invoice went
  // out. A later payment confirmation cannot move that billing cutoff.
  const ids = new Map(messages.map(message => [String(message.invoice_message_id), extractInvoiceId(message)]));
  const seen = new Set();
  const latest = new Map();
  for (const row of rows) {
    const invoiceId = ids.get(String(row.invoice_message_id));
    const key = `${row.trip_id}:${invoiceId}`;
    if (invoiceId && seen.has(key)) continue;
    seen.add(key);
    latest.set(row.trip_id, row);
  }
  return [...latest.values()];
}

function mapTollAuditCharge(row) {
  return {
    toll_charge_id: row.id,
    trxn_at: row.trxn_at,
    post_billing_covered_at: row.post_billing_covered_at ?? null,
    posted_at: row.posted_at,
    amount: roundMoney(row.amount),
    license_plate: row.license_plate || null,
    license_state: row.license_state || null,
    vehicle_nickname: row.vehicle_nickname || row.matched_vehicle_nickname || null,
    matched_vehicle_nickname: row.matched_vehicle_nickname || null,
    matched_vehicle_plate: row.matched_vehicle_plate || null,
    agency_name: row.agency_name || null,
    facility_name: row.facility_name || null,
    plaza_name: row.plaza_name || null,
    lane_name: row.lane_name || null,
    direction: row.direction || null,
    trans_type: row.trans_type || null,
    match_status: row.match_status || null,
    review_status: row.review_status || null,
    matched_trip: row.matched_trip_id
      ? {
          trip_id: row.matched_trip_id,
          reservation_id: row.matched_reservation_id || null,
          guest_name: row.matched_guest_name || null,
          trip_start: row.matched_trip_start || null,
          trip_end: row.matched_trip_end || null,
        }
      : null,
    candidate_trip: row.candidate_trip_id
      ? {
          trip_id: Number(row.candidate_trip_id),
          reservation_id: row.candidate_reservation_id || null,
          guest_name: row.candidate_guest_name || null,
          trip_start: row.candidate_trip_start || null,
          trip_end: row.candidate_trip_end || null,
        }
      : null,
    candidate_trips: Array.isArray(row.candidate_trips_json)
      ? row.candidate_trips_json.map((trip) => ({
          trip_id: Number(trip?.trip_id),
          reservation_id: trip?.reservation_id ?? null,
          guest_name: trip?.guest_name ?? null,
          trip_start: trip?.trip_start ?? null,
          trip_end: trip?.trip_end ?? null,
          workflow_stage: trip?.workflow_stage ?? null,
          hours_from_start:
            trip?.hours_from_start == null ? null : Number(trip.hours_from_start),
        }))
      : [],
  };
}

function indexTollInvoices(messages, snapshots = new Map()) {
  const byTrip = new Map();
  for (const message of messages) {
    const group = byTrip.get(message.trip_id) || [];
    group.push(message);
    byTrip.set(message.trip_id, group);
  }
  const invoices = new Map();
  for (const [tripId, group] of byTrip) {
    const invoice = summarizeTollInvoices(group);
    if (!invoice) continue;
    const snapshot = snapshots.get(Number(tripId));
    if (snapshot) {
      const cutoff = new Date(snapshot.billed_at).getTime();
      const atBilling = summarizeTollInvoices(group.filter((message) => {
        const date = message.message_timestamp || message.created_at;
        return date && new Date(date).getTime() <= cutoff;
      }));
      invoice.cumulative_at_billing = atBilling?.charged_toll_amount ?? null;
    }
    invoices.set(`trip:${tripId}`, invoice);
  }
  return invoices;
}

async function getTollMetricsDetail(rangeKey = "30d") {
  await ensureTollAuditSchema();
  const { key, startDate, endDate } = getDateRange(rangeKey);
  const client = await pool.connect();

  try {
    const settlementPolicy = await getTollSettlementPolicy(client);
    const trips = await fetchTripsInRange(client, startDate, endDate);
    const tripIds = new Set(trips.map((trip) => Number(trip.id)));
    const tollCharges = await fetchTollChargesInRange(client, startDate, endDate, [...tripIds]);
    const allMatchedTripCharges = tollCharges.filter((charge) => tripIds.has(Number(charge.matched_trip_id)));

    const tollInvoiceMessages = await fetchTollInvoiceMessages(
      client,
      trips.map((trip) => trip.id),
      trips.map((trip) => trip.reservation_id)
    );
    const billingSnapshots = await fetchLatestTollBillingSnapshots(
      client,
      trips.map((trip) => trip.id),
      tollInvoiceMessages
    );
    const billingSnapshotByTripId = new Map(
      billingSnapshots.map((snapshot) => [Number(snapshot.trip_id), snapshot])
    );

    const tollInvoicesByTrip = indexTollInvoices(tollInvoiceMessages, billingSnapshotByTripId);

    const attributedTollTotalsByTripId = new Map();
    const tollTimingByTripId = new Map();
    for (const charge of allMatchedTripCharges) {
      if (!charge?.matched_trip_id) continue;
      const tripId = Number(charge.matched_trip_id);
      const current = Number(attributedTollTotalsByTripId.get(tripId) || 0);
      attributedTollTotalsByTripId.set(
        tripId,
        current + Number(charge.amount || 0)
      );
      const timing = tollTimingByTripId.get(tripId) || {
        last_toll_received_at: null,
        charges: [],
      };
      const receivedAt = charge.created_at || charge.posted_at || charge.trxn_at;
      if (
        receivedAt &&
        (!timing.last_toll_received_at ||
          new Date(receivedAt).getTime() > new Date(timing.last_toll_received_at).getTime())
      ) {
        timing.last_toll_received_at = receivedAt;
      }
      timing.charges.push(charge);
      if (charge.source === 'hctra_eztag' && charge.created_at &&
          (!timing.last_hctra_arrival_at || new Date(charge.created_at) > new Date(timing.last_hctra_arrival_at))) {
        timing.last_hctra_arrival_at = charge.created_at;
      }
      tollTimingByTripId.set(tripId, timing);
    }

    for (const trip of trips) {
      Object.assign(trip, settlementState(trip, settlementPolicy,
        tollTimingByTripId.get(Number(trip.id))?.last_hctra_arrival_at));
    }

    function getTollAuditTiming(trip, invoice, { includeCharges = false } = {}) {
      const timing = tollTimingByTripId.get(Number(trip.id)) || {};
      const charges = (timing.charges || []).filter((charge) => !includeCharges || !charge.post_billing_covered_at);
      const snapshot = billingSnapshotByTripId.get(Number(trip.id)) || null;
      const billedAt = snapshot?.billed_at || invoice?.charged_at || null;
      const billedMs = billedAt ? new Date(billedAt).getTime() : NaN;
      const snapshotIds = new Set(
        (snapshot?.toll_charge_ids || []).map((value) => Number(value))
      );
      const postBillingCharges = Number.isFinite(billedMs)
        ? charges.filter((charge) => {
            const receivedMs = new Date(
              charge.created_at || charge.posted_at || charge.trxn_at || 0
            ).getTime();
            return Number.isFinite(receivedMs) && receivedMs > billedMs;
          })
        : [];
      const assignedAfterBilling = Number.isFinite(billedMs) && snapshot
        ? charges.filter((charge) => {
            if (snapshotIds.has(Number(charge.id))) return false;
            const attributedMs = new Date(charge.attributed_at || 0).getTime();
            const receivedMs = new Date(charge.created_at || charge.posted_at || charge.trxn_at || 0).getTime();
            return attributedMs > billedMs && receivedMs <= billedMs;
          })
        : [];
      return {
        billed_at: billedAt,
        last_toll_received_at: timing.last_toll_received_at || null,
        post_billing_toll_count: postBillingCharges.length,
        post_billing_toll_amount: roundMoney(
          postBillingCharges.reduce((sum, charge) => sum + Number(charge.amount || 0), 0)
        ),
        post_billing_assignment_count: assignedAfterBilling.length,
        post_billing_assignment_amount: roundMoney(
          assignedAfterBilling.reduce(
            (sum, charge) => sum + Number(charge.amount || 0),
            0
          )
        ),
        ...(includeCharges && {
          post_billing_charges: charges
            .filter((charge) => postBillingCharges.includes(charge) || assignedAfterBilling.includes(charge))
            .map((charge) => ({
              toll_charge_id: charge.id,
              trxn_at: charge.trxn_at,
              amount: roundMoney(charge.amount),
              facility_name: charge.facility_name,
              plaza_name: charge.plaza_name,
            })),
        }),
        billing_snapshot_available: Boolean(snapshot),
        attributed_at_billing: snapshot
          ? roundMoney(snapshot.attributed_amount)
          : null,
        unresolved_at_billing: snapshot
          ? Number(snapshot.unresolved_vehicle_window_count || 0)
          : null,
        discrepancy_at_billing: snapshot
          ? Number(snapshot.attributed_amount || 0) -
            Number(invoice?.cumulative_at_billing ?? snapshot.billed_amount ?? 0) > 0.009
          : null,
      };
    }

    const outstandingTrips = trips
      .map((trip) => {
        const invoice =
          tollInvoicesByTrip.get(`trip:${trip.id}`) ||
          null;
        const attributedTollAmount = roundMoney(
          attributedTollTotalsByTripId.get(Number(trip.id)) || 0
        );
        const chargedTollAmount =
          trip?.toll_charged_total != null
            ? roundMoney(trip.toll_charged_total)
            : invoice?.charged_toll_amount != null
            ? roundMoney(invoice.charged_toll_amount)
            : null;
        const { amount, closed } = getTripTollShortfall(trip, attributedTollAmount, chargedTollAmount);
        if (closed || amount <= 0) return null;
        const auditTiming = getTollAuditTiming(trip, invoice);
        return {
          trip_id: trip.id,
          reservation_id: trip.reservation_id || null,
          guest_name: trip.guest_name || null,
          turo_vehicle_id: trip.turo_vehicle_id || null,
          vehicle_name: trip.vehicle_name || null,
          vehicle_nickname: trip.vehicle_nickname || null,
          vehicle_plate: trip.vehicle_plate || null,
          trip_start: trip.trip_start || null,
          trip_end: trip.trip_end || null,
          collection_due_at: trip.toll_collection_due_at,
          toll_total: roundMoney(trip.toll_total),
          outstanding_amount: amount,
          attributed_toll_amount: attributedTollAmount,
          charged_toll_amount: chargedTollAmount,
          toll_delta:
            chargedTollAmount == null
              ? null
              : roundMoney(chargedTollAmount - attributedTollAmount),
          charged_at: invoice?.charged_at || null,
          ...auditTiming,
          toll_review_status: getNormalizedTollStatus(trip),
          workflow_stage: trip.workflow_stage || null,
          expense_status: trip.expense_status || null,
        };
      })
      .filter(Boolean)
      .sort((a, b) => new Date(a.trip_end || 0).getTime() - new Date(b.trip_end || 0).getTime());

    const discrepancyTrips = trips
      .map((trip) => {
        const invoice =
          tollInvoicesByTrip.get(`trip:${trip.id}`) ||
          null;
        const recovered = isTripTollRecovered(trip);
        const attributedTollAmount = roundMoney(
          attributedTollTotalsByTripId.get(Number(trip.id)) || 0
        );
        const chargedTollAmount =
          trip?.toll_charged_total != null
            ? roundMoney(trip.toll_charged_total)
            : invoice?.charged_toll_amount != null
            ? roundMoney(invoice.charged_toll_amount)
            : null;

        const auditTiming = getTollAuditTiming(trip, invoice);
        const { amount, closed } = getTripTollShortfall(trip, attributedTollAmount, chargedTollAmount);
        if (!closed || amount <= 0) return null;
        return {
          trip_id: trip.id,
          reservation_id: trip.reservation_id || null,
          guest_name: trip.guest_name || null,
          turo_vehicle_id: trip.turo_vehicle_id || null,
          vehicle_name: trip.vehicle_name || null,
          vehicle_nickname: trip.vehicle_nickname || null,
          vehicle_plate: trip.vehicle_plate || null,
          trip_start: trip.trip_start || null,
          trip_end: trip.trip_end || null,
          charged_toll_amount: chargedTollAmount,
          attributed_toll_amount: attributedTollAmount,
          toll_delta: -amount,
          invoice_toll_amount: invoice?.charged_toll_amount ?? null,
          toll_review_status: getNormalizedTollStatus(trip),
          workflow_stage: trip.workflow_stage || null,
          expense_status: trip.expense_status || null,
          charged_at: invoice?.charged_at || null,
          ...auditTiming,
          loss_amount: amount,
          recovered,
        };
      })
      .filter(Boolean)
      .sort((a, b) => Number(b.loss_amount || 0) - Number(a.loss_amount || 0));

    const postBillingTrips = trips
      .map((trip) => {
        const invoice =
          tollInvoicesByTrip.get(`trip:${trip.id}`) ||
          null;
        if (!invoice?.charged_at && !billingSnapshotByTripId.get(Number(trip.id))?.billed_at) return null;
        const timing = getTollAuditTiming(trip, invoice, { includeCharges: true });
        if (
          !timing.post_billing_toll_count &&
          !timing.post_billing_assignment_count
        ) return null;
        const attributedTollAmount = roundMoney(attributedTollTotalsByTripId.get(Number(trip.id)) || 0);
        return {
          trip_id: trip.id,
          reservation_id: trip.reservation_id || null,
          guest_name: trip.guest_name || null,
          vehicle_name: trip.vehicle_name || null,
          vehicle_nickname: trip.vehicle_nickname || null,
          vehicle_plate: trip.vehicle_plate || null,
          trip_start: trip.trip_start || null,
          trip_end: trip.trip_end || null,
          charged_toll_amount:
            trip.toll_charged_total == null
              ? invoice?.charged_toll_amount ?? null
              : roundMoney(trip.toll_charged_total),
          attributed_toll_amount: attributedTollAmount,
          unbilled_toll_amount: getTripTollShortfall(trip, attributedTollAmount, invoice?.charged_toll_amount).amount,
          ...timing,
        };
      })
      .filter(Boolean)
      .sort(
        (a, b) =>
          new Date(b.last_toll_received_at || 0).getTime() -
          new Date(a.last_toll_received_at || 0).getTime()
      );

    const tripEndById = new Map(
      trips.map((trip) => [Number(trip.id), trip.trip_end || null])
    );
    const receiptLagsHours = allMatchedTripCharges
      .map((charge) => {
        const tripEnd = tripEndById.get(Number(charge.matched_trip_id));
        const receivedAt = charge.created_at || charge.posted_at || charge.trxn_at;
        const lag =
          (new Date(receivedAt || 0).getTime() - new Date(tripEnd || 0).getTime()) /
          3600000;
        return Number.isFinite(lag) && lag >= 0 && lag <= 24 * 14 ? lag : null;
      })
      .filter((value) => value != null)
      .sort((a, b) => a - b);
    const maxReceiptLagHours = receiptLagsHours.length
      ? receiptLagsHours[receiptLagsHours.length - 1]
      : 24;
    const p95ReceiptLagHours = receiptLagsHours.length
      ? receiptLagsHours[
          Math.min(
            receiptLagsHours.length - 1,
            Math.floor(receiptLagsHours.length * 0.95)
          )
        ]
      : 24;

    const unattributedCharges = tollCharges
      .filter(
        (charge) =>
          !charge.matched_trip_id &&
          !["dismissed", "ignored"].includes(
            String(charge.review_status || "").trim().toLowerCase()
          )
      )
      .map(mapTollAuditCharge);

    return {
      range: key,
      attributed_charges: tollCharges.filter((charge) => charge.matched_trip_id).map(mapTollAuditCharge),
      unattributed: {
        total_amount: roundMoney(
          unattributedCharges.reduce((sum, item) => sum + Number(item.amount || 0), 0)
        ),
        count: unattributedCharges.length,
        charges: unattributedCharges,
      },
      outstanding: {
        total_amount: roundMoney(
          outstandingTrips.reduce((sum, item) => sum + item.outstanding_amount, 0)
        ),
        count: outstandingTrips.length,
        trips: outstandingTrips,
      },
      discrepancies: {
        total_loss: roundMoney(
          discrepancyTrips.reduce((sum, item) => sum + Number(item.loss_amount || 0), 0)
        ),
        count: discrepancyTrips.length,
        trips: discrepancyTrips,
      },
      post_billing: {
        total_amount: roundMoney(
          postBillingTrips.reduce(
            (sum, item) =>
              sum +
              Number(item.post_billing_toll_amount || 0) +
              Number(item.post_billing_assignment_amount || 0),
            0
          )
        ),
        count: postBillingTrips.length,
        trips: postBillingTrips,
      },
      arrival_timing: {
        observed_count: receiptLagsHours.length,
        max_hours_after_trip_end: Math.ceil(maxReceiptLagHours),
        p95_hours_after_trip_end: Math.ceil(p95ReceiptLagHours),
        closeout_delay_hours: settlementPolicy.delay_hours,
        policy_sample_count: Number(settlementPolicy.sample_count || 0),
        policy_max_receipt_delay_hours: settlementPolicy.max_hours == null
          ? null : Math.ceil(Number(settlementPolicy.max_hours)),
        buffer_hours: BUFFER_HOURS,
        quiet_hours: QUIET_HOURS,
      },
    };
  } finally {
    client.release();
  }
}

function formatExpenseRows(expenses) {
  return expenses
    .map((expense) => ({
      expense_id: expense.id,
      date: expense.date || null,
      vendor: expense.vendor || null,
      category: expense.category || null,
      expense_scope: expense.expense_scope || "direct",
      vehicle_id: expense.vehicle_id || null,
      vehicle_nickname: expense.vehicle_nickname || null,
      trip_id: expense.trip_id || null,
      reservation_id: expense.reservation_id || null,
      guest_name: expense.guest_name || null,
      price: roundMoney(expense.price),
      tax: roundMoney(expense.tax),
      total_amount: roundMoney(getExpenseTotal(expense)),
    }))
    .sort((a, b) => Number(b.total_amount ?? 0) - Number(a.total_amount ?? 0));
}

// Load the full ledger only when the drawer opens, keeping cached summaries small.
async function getExpenseBreakdown(rangeKey = "30d") {
  const { startDate, endDate } = getDateRange(rangeKey);
  const previous = getPreviousDateRange(startDate, endDate);
  // Match the local calendar dates passed to PostgreSQL's date filters.
  const dayKey = date => date && new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const current = await fetchExpensesInRange(pool, startDate, endDate);
  const prior = previous.startDate
    ? await fetchExpensesInRange(pool, previous.startDate, previous.endDate)
    : null;
  return {
    items: formatExpenseRows(current),
    previous: prior?.map(row => ({
      category: row.category, vendor: row.vendor, total_amount: roundMoney(getExpenseTotal(row)),
    })) ?? null,
    startDate: dayKey(startDate), endDate: dayKey(endDate),
    previousStart: dayKey(previous.startDate), previousEnd: dayKey(previous.endDate),
  };
}

async function getSummaryMetrics(rangeKey = "30d") {
  await ensureTollAuditSchema();
  const { key, startDate, endDate } = getDateRange(rangeKey);
  const previousRange = getPreviousDateRange(startDate, endDate);
  const yearOverYearRange =
    key === "all"
      ? { startDate: null, endDate: null }
      : getYearOverYearDateRange(startDate, endDate);
  const client = await pool.connect();

  try {
    const trips = await fetchTripsInRange(client, startDate, endDate);
    const guestRatings = auditGuestRatings(trips, startDate, endDate);
    const previousTrips = previousRange.startDate
      ? await fetchTripsInRange(client, previousRange.startDate, previousRange.endDate)
      : [];
    const yearOverYearTrips = yearOverYearRange.startDate
      ? await fetchTripsInRange(
          client,
          yearOverYearRange.startDate,
          yearOverYearRange.endDate
        )
      : [];
    const incomeTransactions = await fetchIncomeTransactionsInRange(
      client,
      startDate,
      endDate
    );
    const paymentNotices = await fetchPaymentNoticesInRange(
      client,
      startDate,
      endDate
    );
    const expenses = await fetchExpensesInRange(client, startDate, endDate);
    const lifetimeEnd = getDateRange("all").endDate;
    const [lifetimeTrips, lifetimeExpenses] = await Promise.all([
      key === "all" ? trips : fetchTripsInRange(client, null, lifetimeEnd),
      key === "all" ? expenses : fetchExpensesInRange(client, null, lifetimeEnd),
    ]);
    const completedLifetimeTrips = lifetimeTrips.filter(trip =>
      !trip.deleted_at && !trip.canceled_at &&
      !["canceled", "cancelled"].includes(String(trip.trip_status || "").toLowerCase()) &&
      !["canceled", "cancelled"].includes(String(trip.workflow_stage || "").toLowerCase()) &&
      Date.parse(trip.trip_end) <= Date.now()
    );
    const lifetimeCleaning = lifetimeExpenses.filter(isCleaningExpense)
      .reduce((sum, expense) => sum + getExpenseTotal(expense), 0);
    const lifetimeExpenseTotal = lifetimeExpenses.reduce((sum, expense) => sum + getExpenseTotal(expense), 0);
    const lifetimeTripMiles = lifetimeTrips.reduce((sum, trip) => sum + getTripMiles(trip), 0);
    const previousExpenses = previousRange.startDate
      ? await fetchExpensesInRange(
          client,
          previousRange.startDate,
          previousRange.endDate
        )
      : [];
    const yearOverYearExpenses = yearOverYearRange.startDate
      ? await fetchExpensesInRange(
          client,
          yearOverYearRange.startDate,
          yearOverYearRange.endDate
        )
      : [];
    const latestFmvEstimates = await getLatestVehicleFmvEstimates(client);
    const tollCharges = await fetchTollChargesInRange(client, startDate, endDate);
    const matchedTollCharges = await fetchTollChargesForTripIds(
      client,
      trips.map((trip) => trip.id)
    );
    const tollAccountBalance = await getTollAccountBalance(client);

    const tripIncome = trips.reduce(
      (sum, trip) => sum + getTripProratedAmount(trip, startDate, endDate),
      0
    );
    const previousTripIncome = previousTrips.reduce(
      (sum, trip) =>
        sum +
        getTripProratedAmount(
          trip,
          previousRange.startDate,
          previousRange.endDate
        ),
      0
    );
    const yearOverYearTripIncome = yearOverYearTrips.reduce(
      (sum, trip) =>
        sum +
        getTripProratedAmount(
          trip,
          yearOverYearRange.startDate,
          yearOverYearRange.endDate
        ),
      0
    );
    const fuelReimbursements = trips.reduce(
      (sum, trip) =>
        sum + getTripFuelReimbursementValue(trip, startDate, endDate),
      0
    );
    const previousFuelReimbursements = previousTrips.reduce(
      (sum, trip) =>
        sum +
        getTripFuelReimbursementValue(
          trip,
          previousRange.startDate,
          previousRange.endDate
        ),
      0
    );
    const yearOverYearFuelReimbursements = yearOverYearTrips.reduce(
      (sum, trip) =>
        sum +
        getTripFuelReimbursementValue(
          trip,
          yearOverYearRange.startDate,
          yearOverYearRange.endDate
        ),
      0
    );
    const tollRevenue = trips.reduce(
      (sum, trip) =>
        sum + getTripRecognizedTollRevenueValue(trip, startDate, endDate),
      0
    );
    const previousTollRevenue = previousTrips.reduce(
      (sum, trip) =>
        sum +
        getTripRecognizedTollRevenueValue(
          trip,
          previousRange.startDate,
          previousRange.endDate
        ),
      0
    );
    const yearOverYearTollRevenue = yearOverYearTrips.reduce(
      (sum, trip) =>
        sum +
        getTripRecognizedTollRevenueValue(
          trip,
          yearOverYearRange.startDate,
          yearOverYearRange.endDate
        ),
      0
    );
    const incomeReconciliationBuckets = buildIncomeReconciliationBuckets(
      trips,
      incomeTransactions,
      startDate,
      endDate
    );
    const largestIncomeReconciliationGap = getLargestIncomeReconciliationGap(
      incomeReconciliationBuckets
    );
    const paymentNoticeTotal = paymentNotices.reduce(
      (sum, item) => sum + Number(item?.amount ?? 0),
      0
    );
    const paymentNoticeReconciliationBuckets =
      buildPaymentNoticeReconciliationBuckets(
        paymentNotices,
        incomeTransactions,
        startDate,
        endDate
      );
    const largestPaymentNoticeGap = getLargestIncomeReconciliationGap(
      paymentNoticeReconciliationBuckets
    );
    const turoOutputTripIncome = trips.reduce(
      (sum, trip) => sum + Number(trip?.amount ?? 0),
      0
    );
    const turoOutputFuelReimbursements = trips.reduce(
      (sum, trip) => sum + Number(trip?.fuel_reimbursement_total ?? 0),
      0
    );
    const turoOutputTollReimbursements = trips.reduce((sum, trip) => {
      const tollRevenueValue =
        trip?.toll_charged_total != null ? trip.toll_charged_total : trip?.toll_total;
      return sum + Number(tollRevenueValue ?? 0);
    }, 0);
    const turoOutputCleaningReimbursements = trips.reduce(
      (sum, trip) => sum + Number(trip?.cleaning_reimbursed ?? 0),
      0
    );
    const turoOutputTicketReimbursements = trips.reduce(
      (sum, trip) => sum + Number(trip?.ticket_reimbursed ?? 0),
      0
    );
    const turoOutputTotal = trips.reduce(
      (sum, trip) => sum + getTripTuroOutputValue(trip),
      0
    );
    const scheduledTuroOutputTotal = trips.reduce(
      (sum, trip) =>
        sum + getTripScheduledTuroOutputValue(trip, startDate, endDate),
      0
    );
    const turoOutputDeferredTotal = turoOutputTotal - scheduledTuroOutputTotal;
    const incomeCategoryTotal = incomeTransactions.reduce(
      (sum, item) => sum + Number(item?.amount ?? 0),
      0
    );
    const incomeCategoryVariance = incomeCategoryTotal - scheduledTuroOutputTotal;
    const tripLengthDistribution = buildTripLengthDistribution(trips);

    const tripCountOverlapping = trips.length;
    const yearOverYearTripCountOverlapping = yearOverYearTrips.length;
    const tripMiles = trips.reduce((sum, trip) => sum + getTripMiles(trip), 0);
    const yearOverYearTripMiles = yearOverYearTrips.reduce(
      (sum, trip) => sum + getTripMiles(trip),
      0
    );
    const previousTripMiles = previousTrips.reduce(
      (sum, trip) => sum + getTripMiles(trip),
      0
    );

    const tripCountProrated = trips.reduce(
      (sum, trip) => sum + getTripProratedCount(trip, startDate, endDate),
      0
    );

    const bookedVehicleDays = getBookedVehicleDays(trips, startDate, endDate);
    const previousBookedVehicleDays = getBookedVehicleDays(
      previousTrips,
      previousRange.startDate,
      previousRange.endDate
    );
    const yearOverYearBookedVehicleDays = getBookedVehicleDays(
      yearOverYearTrips,
      yearOverYearRange.startDate,
      yearOverYearRange.endDate
    );

    const earliestTripStartForAll =
      key === "all"
        ? trips.reduce((earliest, trip) => {
            if (!trip?.trip_start) return earliest;
            const tripStart = new Date(trip.trip_start);
            if (Number.isNaN(tripStart.getTime())) return earliest;
            if (!earliest) return tripStart;
            return tripStart.getTime() < earliest.getTime() ? tripStart : earliest;
          }, null)
        : null;

    const calendarDays =
      key === "all"
        ? earliestTripStartForAll
          ? getCalendarDaysInRange(earliestTripStartForAll, endDate)
          : 0
        : getCalendarDaysInRange(startDate, endDate);
    const fleetCalendarDaysAvailable = await fetchFleetCalendarDaysAvailable(
      client,
      key === "all" ? earliestTripStartForAll : startDate,
      endDate
    );
    const previousFleetCalendarDaysAvailable = previousRange.startDate
      ? await fetchFleetCalendarDaysAvailable(
          client,
          previousRange.startDate,
          previousRange.endDate
        )
      : 0;
    const previousCalendarDays = previousRange.startDate
      ? getCalendarDaysInRange(previousRange.startDate, previousRange.endDate)
      : 0;
    const occupancyRate = safeDivide(bookedVehicleDays, fleetCalendarDaysAvailable);
    const previousOccupancyRate = safeDivide(
      previousBookedVehicleDays,
      previousFleetCalendarDaysAvailable
    );
    const occupancyRateDelta = occupancyRate - previousOccupancyRate;

    const expensesTotal = expenses.reduce(
      (sum, expense) => sum + getExpenseTotal(expense),
      0
    );
    const expenseLineItems = formatExpenseRows(expenses).slice(0, 100);
    const previousExpensesTotal = previousExpenses.reduce(
      (sum, expense) => sum + getExpenseTotal(expense),
      0
    );
    const yearOverYearExpensesTotal = yearOverYearExpenses.reduce(
      (sum, expense) => sum + getExpenseTotal(expense),
      0
    );

    const cleaningTotal = expenses
      .filter(isCleaningExpense)
      .reduce((sum, expense) => sum + getExpenseTotal(expense), 0);

    const tollsPaid = expenses
  .filter(isTollExpense)
  .reduce((sum, expense) => sum + getExpenseTotal(expense), 0);

function getTollValueForRange(trip) {
  const tollTotal = Number(trip?.toll_total ?? 0);
  if (!(tollTotal > 0)) return 0;

  if (key === "all") return tollTotal;

  return getTripProratedValue(
    tollTotal,
    trip.trip_start,
    trip.trip_end,
    startDate,
    endDate
  );
}

function getOutstandingTollValue(trip) {
  const tollTotal = Number(trip?.toll_total ?? 0);
  return tollTotal > 0 ? tollTotal : 0;
}

const tollsRecovered = trips.reduce((sum, trip) => {
  if (!isTripTollRecovered(trip)) return sum;

  return sum + getTollValueForRange(trip);
}, 0);

const tollsWithinCollectionWindow = trips.reduce((sum, trip) => {
  if (!isTripTollAttributedOutstanding(trip)) return sum;

  return sum + getOutstandingTollValue(trip);
}, 0);

const tollsUnattributed = tollCharges.reduce((sum, charge) => {
  if (charge?.matched_trip_id) return sum;
  if (
    ["dismissed", "ignored"].includes(
      String(charge?.review_status || "").trim().toLowerCase()
    )
  ) {
    return sum;
  }
  return sum + Number(charge?.amount ?? 0);
}, 0);

const attributedByTripId = new Map();
for (const charge of matchedTollCharges) {
  const tripId = Number(charge.matched_trip_id);
  attributedByTripId.set(
    tripId,
    Number(attributedByTripId.get(tripId) || 0) + Number(charge.amount || 0)
  );
}
    const tripsMissingBilledTotals = trips.filter(trip =>
      trip.toll_charged_total == null && attributedByTripId.get(Number(trip.id)) > 0
    );
    const invoices = indexTollInvoices(await fetchTollInvoiceMessages(
      client,
      tripsMissingBilledTotals.map(trip => trip.id),
      tripsMissingBilledTotals.map(trip => trip.reservation_id)
    ));
    let tollsAttributedOutstanding = 0;
    let tollsUnderbilledLoss = 0;
    for (const trip of trips) {
      const invoice = invoices.get(`trip:${trip.id}`);
      const { amount, closed } = getTripTollShortfall(trip, attributedByTripId.get(Number(trip.id)), invoice?.charged_toll_amount);
      if (closed) tollsUnderbilledLoss += amount;
      else tollsAttributedOutstanding += amount;
    }

    const otherIncome = fuelReimbursements + tollRevenue;
    const revenue = tripIncome + otherIncome;
    const previousOtherIncome = previousFuelReimbursements + previousTollRevenue;
    const previousRevenue = previousTripIncome + previousOtherIncome;
    const yearOverYearOtherIncome =
      yearOverYearFuelReimbursements + yearOverYearTollRevenue;
    const yearOverYearRevenue =
      yearOverYearTripIncome + yearOverYearOtherIncome;
    const revenuePerOverlappingTrip = safeDivide(revenue, tripCountOverlapping);
    const averageTripPrice = safeDivide(tripIncome, tripCountOverlapping);
    const lastYearAverageTripPrice = safeDivide(
      yearOverYearTripIncome,
      yearOverYearTripCountOverlapping
    );
    const averageTripDayPrice = safeDivide(tripIncome, bookedVehicleDays);
    const lastYearAverageTripDayPrice = safeDivide(
      yearOverYearTripIncome,
      yearOverYearBookedVehicleDays
    );
    const yearOverYearRevenuePerOverlappingTrip = safeDivide(
      yearOverYearRevenue,
      yearOverYearTripCountOverlapping
    );
    const avgRevenuePerTripYoyDelta =
      yearOverYearTripCountOverlapping > 0
        ? revenuePerOverlappingTrip - yearOverYearRevenuePerOverlappingTrip
        : null;
    const revenuePerCalendarDay = safeDivide(revenue, calendarDays);
    const previousRevenuePerCalendarDay = safeDivide(
      previousRevenue,
      previousCalendarDays
    );
    const revenuePerCalendarDayDelta =
      revenuePerCalendarDay - previousRevenuePerCalendarDay;
    const revenuePerBookedDay = safeDivide(revenue, bookedVehicleDays);
    const previousRevenuePerBookedDay = safeDivide(
      previousRevenue,
      previousBookedVehicleDays
    );
    const revenuePerBookedDayDelta =
      revenuePerBookedDay - previousRevenuePerBookedDay;
    const netProfit = revenue - expensesTotal;
    const previousNetProfit = previousRevenue - previousExpensesTotal;
    const yearOverYearNetProfit = yearOverYearRevenue - yearOverYearExpensesTotal;
    const revenuePerTripMile = safeDivide(revenue, tripMiles);
    const profitPerTripMile = safeDivide(netProfit, tripMiles);
    const expensePerTripMile = safeDivide(expensesTotal, tripMiles);
    const previousRevenuePerTripMile = safeDivide(previousRevenue, previousTripMiles);
    const previousProfitPerTripMile = safeDivide(previousNetProfit, previousTripMiles);
    const previousExpensePerTripMile = safeDivide(
      previousExpensesTotal,
      previousTripMiles
    );
    const yearOverYearRevenuePerTripMile = safeDivide(
      yearOverYearRevenue,
      yearOverYearTripMiles
    );
    const yearOverYearProfitPerTripMile = safeDivide(
      yearOverYearNetProfit,
      yearOverYearTripMiles
    );
    const yearOverYearExpensePerTripMile = safeDivide(
      yearOverYearExpensesTotal,
      yearOverYearTripMiles
    );
    const fleetValue = latestFmvEstimates.reduce(
      (sum, estimate) => sum + Number(estimate?.estimate_mid ?? 0),
      0
    );
    const previousFleetValue = latestFmvEstimates.reduce(
      (sum, estimate) => sum + Number(estimate?.previous_estimate_mid ?? estimate?.estimate_mid ?? 0),
      0
    );
    const fleetValueChange = fleetValue - previousFleetValue;
    const fleetValueUpdatedAt =
      latestFmvEstimates.reduce((latest, estimate) => {
        const candidate = estimate?.estimated_at || null;
        if (!candidate) return latest;
        if (!latest) return candidate;
        return new Date(candidate).getTime() > new Date(latest).getTime()
          ? candidate
          : latest;
      }, null) || null;

    return {
      range: key,
      revenue: roundMoney(revenue),
      previous_revenue: roundMoney(previousRevenue),
      revenue_delta: roundMoney(revenue - previousRevenue),
      trip_income: roundMoney(tripIncome),
      other_income: roundMoney(otherIncome),
      fuel_reimbursements: roundMoney(fuelReimbursements),
      toll_revenue: roundMoney(tollRevenue),
      turo_output_total: roundMoney(turoOutputTotal),
      turo_output_trip_income: roundMoney(turoOutputTripIncome),
      turo_output_fuel_reimbursements: roundMoney(turoOutputFuelReimbursements),
      turo_output_toll_reimbursements: roundMoney(turoOutputTollReimbursements),
      turo_output_cleaning_reimbursements: roundMoney(
        turoOutputCleaningReimbursements
      ),
      turo_output_ticket_reimbursements: roundMoney(
        turoOutputTicketReimbursements
      ),
      scheduled_turo_output_total: roundMoney(scheduledTuroOutputTotal),
      turo_output_deferred_total: roundMoney(turoOutputDeferredTotal),
      income_category_total: roundMoney(incomeCategoryTotal),
      income_category_variance: roundMoney(incomeCategoryVariance),
      income_category_coverage_rate: roundNumber(
        safeDivide(incomeCategoryTotal, scheduledTuroOutputTotal)
      ),
      income_transaction_count: incomeTransactions.length,
      income_reconciliation_buckets: incomeReconciliationBuckets,
      income_reconciliation_largest_gap: largestIncomeReconciliationGap,
      payment_notice_total: roundMoney(paymentNoticeTotal),
      payment_notice_count: paymentNotices.length,
      payment_notice_vs_income_variance: roundMoney(
        incomeCategoryTotal - paymentNoticeTotal
      ),
      payment_notice_vs_expected_variance: roundMoney(
        paymentNoticeTotal - scheduledTuroOutputTotal
      ),
      payment_notice_reconciliation_buckets: paymentNoticeReconciliationBuckets,
      payment_notice_reconciliation_largest_gap: largestPaymentNoticeGap,
      expenses: roundMoney(expensesTotal),
      previous_expenses: roundMoney(previousExpensesTotal),
      expenses_delta: roundMoney(expensesTotal - previousExpensesTotal),
      expense_line_items: expenseLineItems,
      net_profit: roundMoney(netProfit),
      previous_net_profit: roundMoney(previousNetProfit),
      net_profit_delta: roundMoney(netProfit - previousNetProfit),
      fleet_value: roundMoney(fleetValue),
      fleet_value_previous: roundMoney(previousFleetValue),
      fleet_value_change: roundMoney(fleetValueChange),
      fleet_value_updated_at: fleetValueUpdatedAt,

      trip_count_overlapping: tripCountOverlapping,
      trip_count_prorated: roundNumber(tripCountProrated, 2),
      guest_ratings_received: guestRatings.received,
      guest_ratings_open: guestRatings.open,
      guest_ratings_outstanding: guestRatings.outstanding,
      cleaning_cost_per_trip_all_time: completedLifetimeTrips.length ? roundMoney(lifetimeCleaning / completedLifetimeTrips.length) : null,
      expense_per_trip_mile_all_time: lifetimeTripMiles > 0 ? roundMoney(lifetimeExpenseTotal / lifetimeTripMiles) : null,
      trip_miles: roundNumber(tripMiles, 1),
      trip_length_distribution: tripLengthDistribution,

      booked_vehicle_days: bookedVehicleDays,
      calendar_days: calendarDays,
      fleet_calendar_days_available: fleetCalendarDaysAvailable,
      occupancy_rate: roundNumber(occupancyRate, 4),
      previous_occupancy_rate: roundNumber(previousOccupancyRate, 4),
      occupancy_rate_delta: roundNumber(occupancyRateDelta, 4),
      occupancy_previous_period: previousRange.startDate
        ? {
            start_date: previousRange.startDate.toISOString(),
            end_date: previousRange.endDate.toISOString(),
            booked_vehicle_days: roundNumber(previousBookedVehicleDays, 2),
            calendar_days: previousCalendarDays,
            fleet_calendar_days_available: previousFleetCalendarDaysAvailable,
          }
        : null,

      revenue_per_overlapping_trip: roundMoney(revenuePerOverlappingTrip),
      average_trip_price: roundMoney(averageTripPrice),
      last_year_average_trip_price:
        yearOverYearTripCountOverlapping > 0
          ? roundMoney(lastYearAverageTripPrice)
          : null,
      average_trip_price_yoy_delta:
        yearOverYearTripCountOverlapping > 0
          ? roundMoney(averageTripPrice - lastYearAverageTripPrice)
          : null,
      average_trip_day_price: roundMoney(averageTripDayPrice),
      last_year_average_trip_day_price:
        yearOverYearBookedVehicleDays > 0
          ? roundMoney(lastYearAverageTripDayPrice)
          : null,
      average_trip_day_price_yoy_delta:
        yearOverYearBookedVehicleDays > 0
          ? roundMoney(averageTripDayPrice - lastYearAverageTripDayPrice)
          : null,
      last_year_revenue_per_overlapping_trip:
        yearOverYearTripCountOverlapping > 0
          ? roundMoney(yearOverYearRevenuePerOverlappingTrip)
          : null,
      avg_revenue_per_trip_yoy_delta:
        avgRevenuePerTripYoyDelta == null
          ? null
          : roundMoney(avgRevenuePerTripYoyDelta),
      avg_revenue_per_trip_yoy_delta_pct:
        avgRevenuePerTripYoyDelta == null ||
        !yearOverYearRevenuePerOverlappingTrip
          ? null
          : roundNumber(
              avgRevenuePerTripYoyDelta / yearOverYearRevenuePerOverlappingTrip,
              4
            ),
      avg_revenue_per_trip_last_year_period: yearOverYearRange.startDate
        ? {
            start_date: yearOverYearRange.startDate.toISOString(),
            end_date: yearOverYearRange.endDate.toISOString(),
            revenue: roundMoney(yearOverYearRevenue),
            trip_count_overlapping: yearOverYearTripCountOverlapping,
            revenue_per_overlapping_trip:
              yearOverYearTripCountOverlapping > 0
                ? roundMoney(yearOverYearRevenuePerOverlappingTrip)
                : null,
          }
        : null,
      revenue_per_prorated_trip: roundMoney(
        safeDivide(revenue, tripCountProrated)
      ),
      revenue_per_trip_mile: roundMoney(revenuePerTripMile),
      previous_revenue_per_trip_mile:
        previousTripMiles > 0 ? roundMoney(previousRevenuePerTripMile) : null,
      revenue_per_trip_mile_delta:
        previousTripMiles > 0
          ? roundMoney(revenuePerTripMile - previousRevenuePerTripMile)
          : null,
      last_year_revenue_per_trip_mile:
        yearOverYearTripMiles > 0 ? roundMoney(yearOverYearRevenuePerTripMile) : null,
      revenue_per_trip_mile_yoy_delta:
        yearOverYearTripMiles > 0
          ? roundMoney(revenuePerTripMile - yearOverYearRevenuePerTripMile)
          : null,
      profit_per_trip_mile: roundMoney(profitPerTripMile),
      previous_profit_per_trip_mile:
        previousTripMiles > 0 ? roundMoney(previousProfitPerTripMile) : null,
      profit_per_trip_mile_delta:
        previousTripMiles > 0
          ? roundMoney(profitPerTripMile - previousProfitPerTripMile)
          : null,
      last_year_profit_per_trip_mile:
        yearOverYearTripMiles > 0 ? roundMoney(yearOverYearProfitPerTripMile) : null,
      profit_per_trip_mile_yoy_delta:
        yearOverYearTripMiles > 0
          ? roundMoney(profitPerTripMile - yearOverYearProfitPerTripMile)
          : null,
      expense_per_trip_mile: roundMoney(expensePerTripMile),
      previous_expense_per_trip_mile:
        previousTripMiles > 0 ? roundMoney(previousExpensePerTripMile) : null,
      expense_per_trip_mile_delta:
        previousTripMiles > 0
          ? roundMoney(expensePerTripMile - previousExpensePerTripMile)
          : null,
      last_year_expense_per_trip_mile:
        yearOverYearTripMiles > 0 ? roundMoney(yearOverYearExpensePerTripMile) : null,
      expense_per_trip_mile_yoy_delta:
        yearOverYearTripMiles > 0
          ? roundMoney(expensePerTripMile - yearOverYearExpensePerTripMile)
          : null,
      revenue_per_booked_day: roundMoney(
        revenuePerBookedDay
      ),
      previous_revenue_per_booked_day: roundMoney(previousRevenuePerBookedDay),
      revenue_per_booked_day_delta: roundMoney(revenuePerBookedDayDelta),
      revenue_per_calendar_day: roundMoney(
        revenuePerCalendarDay
      ),
      previous_revenue_per_calendar_day: roundMoney(
        previousRevenuePerCalendarDay
      ),
      revenue_per_calendar_day_delta: roundMoney(
        revenuePerCalendarDayDelta
      ),
      revenue_previous_period: previousRange.startDate
        ? {
            start_date: previousRange.startDate.toISOString(),
            end_date: previousRange.endDate.toISOString(),
            revenue: roundMoney(previousRevenue),
            revenue_per_calendar_day: roundMoney(previousRevenuePerCalendarDay),
            revenue_per_booked_day: roundMoney(previousRevenuePerBookedDay),
            calendar_days: previousCalendarDays,
            booked_vehicle_days: roundNumber(previousBookedVehicleDays, 2),
          }
        : null,

      cleaning_cost_per_overlapping_trip: roundMoney(
        safeDivide(cleaningTotal, tripCountOverlapping)
      ),
      cleaning_cost_per_prorated_trip: roundMoney(
        safeDivide(cleaningTotal, tripCountProrated)
      ),

      tolls_paid: roundMoney(tollsPaid),
      tolls_recovered: roundMoney(tollsRecovered),
      tolls_attributed_outstanding: roundMoney(tollsAttributedOutstanding),
      tolls_unattributed: roundMoney(tollsUnattributed),
      tolls_underbilled_loss: roundMoney(tollsUnderbilledLoss),
      toll_account_balance: {
        ...tollAccountBalance,
        anchorBalance:
          tollAccountBalance.anchorBalance == null
            ? null
            : roundMoney(tollAccountBalance.anchorBalance),
        fundingAdded: roundMoney(tollAccountBalance.fundingAdded),
        tollsDeducted: roundMoney(tollAccountBalance.tollsDeducted),
        currentBalance:
          tollAccountBalance.currentBalance == null
            ? null
            : roundMoney(tollAccountBalance.currentBalance),
      },
      toll_recovery_rate: roundNumber(safeDivide(tollsRecovered, tollsPaid)),
      toll_effective_recovery_rate: roundNumber(
        safeDivide(tollsRecovered + tollsWithinCollectionWindow, tollsPaid)
      ),
    };
  } finally {
    client.release();
  }
}

module.exports = {
  getExpenseBreakdown,
  getSummaryMetrics,
  getTollMetricsDetail,
};
