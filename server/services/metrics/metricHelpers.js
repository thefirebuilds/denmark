// ------------------------------------------------------------

const TOLL_COLLECTION_WAIT_HOURS = 100;
// /server/services/metrics/metricHelpers.js
// Shared helpers for metrics date windows, money math, mileage,
// and allocation logic.
// ------------------------------------------------------------

function isTripTollRecovered(trip) {
  const workflowStage = String(trip?.workflow_stage || "").toLowerCase();
  const expenseStatus = String(trip?.expense_status || "").toLowerCase();
  const tollReviewStatus = String(trip?.toll_review_status || "").toLowerCase();
  const tollTotal = toNumber(trip?.toll_total);
  const tollChargedTotal = toNumber(trip?.toll_charged_total);

  if (trip?.completed_at) return true;
  if (trip?.closed_out || trip?.closed_out_at) return true;
  if (["complete", "completed", "resolved", "waived"].includes(expenseStatus)) return true;
  if (["complete", "completed", "closed"].includes(workflowStage)) return true;
  if (["billed", "waived"].includes(tollReviewStatus)) return true;
  if (tollTotal > 0 && tollChargedTotal + 0.01 >= tollTotal) return true;
  if (workflowStage === "check_in" && tollReviewStatus !== "pending") return true;

  return false;
}

function isTripTollAttributedOutstanding(trip) {
  const tollTotal = toNumber(trip?.toll_total);
  if (tollTotal <= 0) return false;
  const tripEnd = trip?.trip_end ? new Date(trip.trip_end) : null;
  if (!tripEnd || Number.isNaN(tripEnd.getTime()) || tripEnd.getTime() > Date.now()) {
    return false;
  }
  const tollReviewStatus = String(trip?.toll_review_status || "").toLowerCase();
  if (["billed", "waived"].includes(tollReviewStatus)) return false;

  return !isTripTollCollectionOverdue(trip);
}

function isTripTollCollectionOverdue(trip, now = Date.now()) {
  if (typeof trip?.toll_collection_ready === 'boolean') return trip.toll_collection_ready;
  if (trip?.toll_collection_due_at) return now >= new Date(trip.toll_collection_due_at).getTime();
  const tripEndMs = trip?.trip_end ? new Date(trip.trip_end).getTime() : NaN;
  if (!Number.isFinite(tripEndMs)) return false;
  return now >= tripEndMs + TOLL_COLLECTION_WAIT_HOURS * 60 * 60 * 1000;
}

function getTripTollShortfall(trip, attributedAmount, invoiceAmount) {
  const charged = trip.toll_charged_total ?? invoiceAmount;
  const amount = Math.max(0, roundMoney(toNumber(attributedAmount) - Math.max(0, toNumber(charged))));
  return { amount, closed: trip.closed_out === true || Boolean(trip.closed_out_at) };
}

function getTripFuelReimbursementValue(trip, rangeStart, rangeEnd) {
  return getTripProratedValue(
    trip?.fuel_reimbursement_total,
    trip?.trip_start,
    trip?.trip_end,
    rangeStart,
    rangeEnd
  );
}

function getTripRecognizedTollRevenueValue(trip, rangeStart, rangeEnd) {
  if (!isTripTollRecovered(trip)) return 0;

  const chargedTollTotal =
    trip?.toll_charged_total != null ? trip.toll_charged_total : trip?.toll_total;

  return getTripProratedValue(
    chargedTollTotal,
    trip?.trip_start,
    trip?.trip_end,
    rangeStart,
    rangeEnd
  );
}

function getTripProratedCount(trip, rangeStart, rangeEnd) {
  const totalDays = getTripTotalDays(trip?.trip_start, trip?.trip_end);
  const overlapDays = getOverlapDays(trip?.trip_start, trip?.trip_end, rangeStart, rangeEnd);

  if (!totalDays || !overlapDays) return 0;
  return overlapDays / totalDays;
}

function getCalendarDaysInRange(startDate, endDate) {
  if (!endDate) return 0;
  if (!startDate) return 0;

  const millis = endOfDay(endDate).getTime() - startOfDay(startDate).getTime();
  return Math.max(0, Math.floor(millis / 86400000) + 1);
}

function getTripTotalDays(tripStartInput, tripEndInput) {
  if (!tripStartInput || !tripEndInput) return 0;

  const tripStart = new Date(tripStartInput);
  const tripEnd = new Date(tripEndInput);

  if (Number.isNaN(tripStart.getTime()) || Number.isNaN(tripEnd.getTime())) {
    return 0;
  }

  const millis = endOfDay(tripEnd).getTime() - startOfDay(tripStart).getTime();
  return Math.max(0, Math.floor(millis / 86400000) + 1);
}

function getTripProratedValue(value, tripStartInput, tripEndInput, rangeStart, rangeEnd) {
  const totalValue = toNumber(value);
  const totalDays = getTripTotalDays(tripStartInput, tripEndInput);
  const overlapDays = getOverlapDays(tripStartInput, tripEndInput, rangeStart, rangeEnd);

  if (!totalValue || !totalDays || !overlapDays) return 0;
  return totalValue * (overlapDays / totalDays);
}

function getTripProratedAmount(trip, rangeStart, rangeEnd) {
  return getTripProratedValue(
    trip?.amount,
    trip?.trip_start,
    trip?.trip_end,
    rangeStart,
    rangeEnd
  );
}

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function endOfDay(date) {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

function parseDateOnly(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [, year, month, day] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day));
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

function getCustomDateRange(rangeKey) {
  const match = String(rangeKey || "")
    .trim()
    .toLowerCase()
    .match(/^custom:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/);

  if (!match) return null;

  const firstDate = parseDateOnly(match[1]);
  const secondDate = parseDateOnly(match[2]);
  if (!firstDate || !secondDate) return null;

  const start = firstDate <= secondDate ? firstDate : secondDate;
  const end = firstDate <= secondDate ? secondDate : firstDate;

  return {
    key: "custom",
    startDate: startOfDay(start),
    endDate: endOfDay(end),
  };
}

function getDateRange(rangeKey = "30d") {
  const now = new Date();
  const todayStart = startOfDay(now);
  const todayEnd = endOfDay(now);
  const customRange = getCustomDateRange(rangeKey);

  if (customRange) return customRange;

  switch (String(rangeKey).toLowerCase()) {
    case "7":
    case "7d":
      return {
        key: "7d",
        startDate: addDays(todayStart, -6),
        endDate: todayEnd,
      };

    case "30":
    case "30d":
      return {
        key: "30d",
        startDate: addDays(todayStart, -29),
        endDate: todayEnd,
      };

    case "90":
    case "90d":
      return {
        key: "90d",
        startDate: addDays(todayStart, -89),
        endDate: todayEnd,
      };

    case "ytd": {
      const yearStart = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
      return {
        key: "ytd",
        startDate: yearStart,
        endDate: todayEnd,
      };
    }

    case "all":
    case "daily-all":
      return {
        key: String(rangeKey).toLowerCase(),
        startDate: null,
        endDate: todayEnd,
      };

    default:
      return {
        key: "30d",
        startDate: addDays(todayStart, -29),
        endDate: todayEnd,
      };
  }
}

function toNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function roundMoney(value) {
  return Number(toNumber(value).toFixed(2));
}

function roundNumber(value, decimals = 2) {
  return Number(toNumber(value).toFixed(decimals));
}

function safeDivide(numerator, denominator, fallback = 0) {
  const n = toNumber(numerator);
  const d = toNumber(denominator);
  if (!d) return fallback;
  return n / d;
}

function clampNonNegative(value) {
  return Math.max(0, toNumber(value));
}

function getExpenseTotal(expense) {
  if (!expense) return 0;
  return toNumber(expense.total_cost, toNumber(expense.price) + toNumber(expense.tax));
}

function normalizeCategory(category) {
  return String(category || "").trim().toLowerCase();
}

function isTollExpense(expense) {
  const category = normalizeCategory(expense?.category);
  const vendor = String(expense?.vendor || "").toLowerCase();
  return category === "tolls" || vendor.includes("hctra");
}

function isCleaningExpense(expense) {
  return normalizeCategory(expense?.category) === "cleaning";
}

function isOnboardingExpense(expense) {
  return normalizeCategory(expense?.category) === "onboarding";
}

function tripOverlapsRange(trip, startDate, endDate) {
  if (!trip?.trip_start || !trip?.trip_end) return false;

  const tripStart = new Date(trip.trip_start);
  const tripEnd = new Date(trip.trip_end);

  if (Number.isNaN(tripStart.getTime()) || Number.isNaN(tripEnd.getTime())) {
    return false;
  }

  if (!startDate && !endDate) return true;
  if (!startDate) return tripStart <= endDate;
  if (!endDate) return tripEnd >= startDate;

  return tripStart <= endDate && tripEnd >= startDate;
}

function getOverlapDays(tripStartInput, tripEndInput, rangeStart, rangeEnd) {
  if (!tripStartInput || !tripEndInput) return 0;

  const tripStart = new Date(tripStartInput);
  const tripEnd = new Date(tripEndInput);

  if (Number.isNaN(tripStart.getTime()) || Number.isNaN(tripEnd.getTime())) {
    return 0;
  }

  const start = rangeStart ? new Date(Math.max(tripStart.getTime(), rangeStart.getTime())) : tripStart;
  const end = rangeEnd ? new Date(Math.min(tripEnd.getTime(), rangeEnd.getTime())) : tripEnd;

  if (end < start) return 0;

  const millis = endOfDay(end).getTime() - startOfDay(start).getTime();
  return Math.max(0, Math.floor(millis / 86400000) + 1);
}

function getTripMiles(trip) {
  const start = toNumber(trip?.starting_odometer, NaN);
  const end = toNumber(trip?.ending_odometer, NaN);

  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  if (end < start) return 0;

  return end - start;
}

function toMapBy(array, keyFn) {
  const map = new Map();
  for (const item of array || []) {
    map.set(keyFn(item), item);
  }
  return map;
}

function sumBy(array, valueFn) {
  return (array || []).reduce((sum, item) => sum + toNumber(valueFn(item)), 0);
}

function auditGuestRatings(trips, startDate, endDate, now = new Date()) {
  const canceled = new Set(["canceled", "cancelled"]);
  const started = new Set(["in_progress", "check_in", "awaiting_expenses", "complete"]);
  const reviewCutoff = now.getTime() - 10 * 24 * 60 * 60 * 1000;
  let received = 0;
  let open = 0;
  const outstanding = [];

  for (const trip of trips) {
    const stage = trip.workflow_stage?.toLowerCase();
    if (trip.deleted_at || trip.canceled_at || canceled.has(trip.trip_status?.toLowerCase()) || canceled.has(stage)) continue;
    const end = Date.parse(trip.trip_end);
    if (!Number.isFinite(end) || (startDate && end < startDate) || end > endDate) continue;

    if (trip.guest_rating_received) {
      received++;
    } else if (end <= now && (trip.returned_at || trip.closed_out || started.has(stage))) {
      const withinWindow = end > reviewCutoff;
      if (withinWindow) open++;
      outstanding.push({
        trip_id: trip.id,
        reservation_id: trip.reservation_id,
        guest_name: trip.guest_name,
        trip_end: trip.trip_end,
        within_review_window: withinWindow,
      });
    }
  }

  outstanding.sort((a, b) => Date.parse(a.trip_end) - Date.parse(b.trip_end));
  return { received, open, outstanding };
}

function countGuestRatings(trips, startDate, endDate, now = new Date()) {
  const { received, open } = auditGuestRatings(trips, startDate, endDate, now);
  return { received, open };
}

module.exports = {
  auditGuestRatings,
  TOLL_COLLECTION_WAIT_HOURS,
  clampNonNegative,
  countGuestRatings,
  getCalendarDaysInRange,
  getDateRange,
  getExpenseTotal,
  getOverlapDays,
  getTripMiles,
  getTripFuelReimbursementValue,
  getTripRecognizedTollRevenueValue,
  getTripProratedAmount,
  getTripProratedCount,
  getTripProratedValue,
  getTripTotalDays,
  isCleaningExpense,
  isOnboardingExpense,
  isTollExpense,
  isTripTollAttributedOutstanding,
  getTripTollShortfall,
  isTripTollCollectionOverdue,
  isTripTollRecovered,
  normalizeCategory,
  roundMoney,
  roundNumber,
  safeDivide,
  startOfDay,
  endOfDay,
  sumBy,
  toMapBy,
  toNumber,
  tripOverlapsRange,
};
