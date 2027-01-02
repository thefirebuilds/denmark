const { DateTime } = require("luxon");
const { buildDemandSampler } = require("./historicalDemand");

const ZONE = "America/Chicago";
const HOUR = 3600000;
const SLOT = 15 * 60000;
const HORIZONS = ["today", "48h", "7d", "14d", "30d", "60d", "90d"];
const PERIODS = ["30", "90", "180", "365", "all"];
const ACTIVITIES = {
  returnInspection: ["Return inspection and photography", 15, 1, "return"],
  interior: ["Interior cleaning", 25, 1, "return"],
  exterior: ["Exterior cleaning", 15, 0.5, "return"],
  fuel: ["Refueling", 15, 0.35, "return"],
  preTrip: ["Pre-trip inspection and photography", 15, 1, "departure"],
  prep: ["Departure preparation", 10, 1, "departure"],
  admin: ["Guest communication and administration", 5, 1, "departure"],
  delivery: ["Airport delivery travel", 75, 1, "departure", "airport"],
  retrieval: ["Airport retrieval travel", 75, 1, "return", "airport"],
  heavy: ["Additional heavy cleaning", 45, 0.1, "return"],
};
const CLEANING = new Set(["interior", "exterior", "heavy"]);
const defaults = {
  iterations: 5000, prepHours: 24, returnHours: 12, contingencyMinutes: 15,
  autoLearn: false, useHistoricalCancellation: true,
  weekdays: Array.from({ length: 7 }, (_, day) => ({
    capacity: day < 5 ? 3 : 6,
    windows: day < 5 ? [["07:00", "09:00"], ["17:00", "21:00"]] : [["08:00", "20:00"]],
    unavailable: [],
  })),
  overrides: {}, listingRules: {}, travelRules: [],
  activities: Object.fromEntries(Object.entries(ACTIVITIES).map(([key, [, minutes, probability]]) =>
    [key, { minutes, min: minutes, max: minutes, probability, enabled: true, manual: false }])),
};

function check(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { statusCode: 400 });
}
function number(value, min, max) {
  check(typeof value === "number" && Number.isFinite(value) && value >= min && value <= max,
    `Expected a number from ${min} to ${max}.`);
  return value;
}
function windowList(value) {
  check(Array.isArray(value) && value.length <= 24 && value.every(window => Array.isArray(window) &&
    window.length === 2 && window.every(time => typeof time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/.test(time)) &&
    window[0] !== window[1]), "Use pairs of HH:mm times for working windows.");
  return value;
}
function capacityDay(day) {
  return { capacity: number(day.capacity, 0, 24), windows: windowList(day.windows), unavailable: windowList(day.unavailable || []) };
}
function normalizeConfig(value = {}) {
  check(value && typeof value === "object" && !Array.isArray(value), "Settings must be an object.");
  const settings = { ...defaults, ...value };
  check(Array.isArray(settings.weekdays) && settings.weekdays.length === 7, "Supply seven weekday schedules beginning Monday.");
  for (const category of ["overrides", "listingRules", "activities"]) {
    check(settings[category] && typeof settings[category] === "object" && !Array.isArray(settings[category]), `Invalid ${category} settings.`);
  }
  const overrides = Object.entries(settings.overrides);
  check(overrides.length <= 366 && overrides.every(([day]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && DateTime.fromISO(day).isValid),
    "Date overrides require valid YYYY-MM-DD dates.");
  const listings = Object.entries(settings.listingRules);
  check(listings.length <= 250 && listings.every(([id]) => /^\d+$/.test(id)), "Listing rules must be keyed by vehicle ID.");
  check(Array.isArray(settings.travelRules) && settings.travelRules.length <= 100, "Provide up to 100 travel rules.");
  return {
    iterations: Math.round(number(settings.iterations, 100, 5000)),
    prepHours: number(settings.prepHours, 0.25, 72),
    returnHours: number(settings.returnHours, 0.25, 72),
    contingencyMinutes: number(settings.contingencyMinutes, 0, 120),
    autoLearn: settings.autoLearn === true,
    useHistoricalCancellation: settings.useHistoricalCancellation === true,
    weekdays: settings.weekdays.map(capacityDay),
    overrides: Object.fromEntries(overrides.map(([day, schedule]) => [day, capacityDay(schedule)])),
    listingRules: Object.fromEntries(listings.map(([id, rule]) => [id, {
      confirmed: rule.confirmed === true, snoozed: rule.snoozed === true,
      advanceHours: number(rule.advanceHours, 0, 720),
      minHours: number(rule.minHours, 1, 720),
      maxHours: number(rule.maxHours, rule.minHours, 2160),
      bufferHours: number(rule.bufferHours, 0, 168),
      airport: rule.airport === true,
      blackoutDates: Array.isArray(rule.blackoutDates) ? rule.blackoutDates.filter(day =>
        typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)).slice(0, 366) : [],
    }])),
    travelRules: settings.travelRules.map(rule => {
      check(typeof rule.location === "string" && rule.location.length > 0 && rule.location.length <= 100, "Each travel rule needs a location label.");
      return { location: rule.location.toLowerCase(), from: number(rule.from, 0, 23),
        to: number(rule.to, 1, 24), minutes: number(rule.minutes, 0, 720) };
    }),
    activities: Object.fromEntries(Object.keys(ACTIVITIES).map(key => {
      const supplied = settings.activities[key] || {};
      const activity = { ...defaults.activities[key], ...supplied };
      if (supplied.minutes != null && supplied.min == null) activity.min = supplied.minutes;
      if (supplied.minutes != null && supplied.max == null) activity.max = supplied.minutes;
      return [key, { minutes: number(activity.minutes, 0, 720), min: number(activity.min, 0, activity.minutes),
        max: number(activity.max, activity.minutes, 720), probability: number(activity.probability, 0, 1),
        enabled: activity.enabled !== false, manual: activity.manual === true }];
    })),
  };
}

const local = ms => DateTime.fromMillis(ms, { zone: ZONE });
const timestamp = value => value ? new Date(value).getTime() : NaN;
const airport = location => /\b(?:airport|aus|abia|bergstrom|bergström)\b|parking spot\s*-?\s*west|1600\s+(?:e\.?|east)\s+(?:hwy|highway)\s*71/i.test(location || "");
const round = value => Math.round(value * 100) / 100;
const mean = values => values.reduce((sum, value) => sum + value, 0) / (values.length || 1);
function quantile(values, probability) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(probability * sorted.length) - 1)];
}
function randomSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}
function bounds(now, horizon) {
  const today = local(now).startOf("day");
  return horizon === "48h" ? now + 48 * HOUR : today.plus({ days: horizon === "today" ? 1 : Number(horizon.slice(0, -1)) }).toMillis();
}
function localClock(day, time) {
  if (time === "24:00") return day.plus({ days: 1 }).toMillis();
  const [hour, minute] = time.split(":").map(Number);
  return day.set({ hour, minute }).toMillis();
}
function workingWindows(day, ranges) {
  return ranges.map(([start, end]) => [localClock(day, start), localClock(end < start ? day.plus({ days: 1 }) : day, end)]);
}
function prepareCalendar(now, end, config) {
  const days = [];
  const slots = [];
  const first = Math.ceil(now / SLOT) * SLOT;
  for (let day = local(now).startOf("day"); day.toMillis() < end; day = day.plus({ days: 1 })) {
    days.push({ date: day.toISODate(), start: day.toMillis(), weekday: day.weekday,
      capacity: (config.overrides[day.toISODate()] || config.weekdays[day.weekday - 1]).capacity });
  }
  let dayIndex = 0;
  const byDate = new Map();
  for (let time = first; time < end; time += SLOT) {
    while (dayIndex + 1 < days.length && time >= days[dayIndex + 1].start) dayIndex++;
    const date = local(time);
    const key = date.toISODate();
    if (!byDate.has(key)) {
      const day = date.startOf("day");
      const previous = day.minus({ days: 1 });
      const schedule = config.overrides[key] || config.weekdays[day.weekday - 1];
      const prior = config.overrides[previous.toISODate()] || config.weekdays[previous.weekday - 1];
      byDate.set(key, [
        [...workingWindows(day, schedule.windows), ...workingWindows(previous, prior.windows)],
        [...workingWindows(day, schedule.unavailable), ...workingWindows(previous, prior.unavailable)],
      ]);
    }
    const [available, unavailable] = byDate.get(key);
    slots.push({ day: dayIndex, hour: date.hour, open: available.some(([a, b]) => time >= a && time + SLOT <= b) &&
      !unavailable.some(([a, b]) => time < b && time + SLOT > a) });
  }
  return { days, slots, first, index: time => {
    let index = days.findLastIndex(day => day.start <= time);
    return time < end && time >= now ? Math.max(0, index) : -1;
  } };
}

function normalizeTrips(rows) {
  return rows.map(row => ({
    ...row, start: timestamp(row.trip_start), end: timestamp(row.trip_end),
    actualStart: timestamp(row.started_at), actualEnd: timestamp(row.returned_at), booked: timestamp(row.booked_at),
    requestedStart: timestamp(row.original_start) || timestamp(row.trip_start),
    requestedEnd: timestamp(row.original_end) || timestamp(row.trip_end),
    canceled: row.canceled_at != null || /cancel/.test(row.workflow_stage || "") || /cancel/.test(row.status || ""),
    departureAirport: airport(row.pickup_location), returnAirport: airport(row.return_location),
  }));
}

function activitiesFor(event, config, learned) {
  const travelRule = config.travelRules.find(rule => event.location?.toLowerCase().includes(rule.location) &&
    (rule.from < rule.to ? event.hour >= rule.from && event.hour < rule.to : event.hour >= rule.from || event.hour < rule.to));
  const definition = Object.entries(ACTIVITIES).filter(([key, [, , , phase, restriction]]) =>
    phase === event.phase && (!restriction || event.airport || travelRule) &&
    (!CLEANING.has(key) || !event.cleaned) && (key !== "fuel" || !event.fueled) &&
    (!event.prepared || !["preTrip", "prep"].includes(key)));
  return definition.flatMap(([key, [label]]) => {
    const setting = config.activities[key];
    if (!setting.enabled) return [];
    const travel = key === "delivery" || key === "retrieval";
    const override = travel ? travelRule : null;
    const measured = config.autoLearn && !setting.manual && learned[key]?.count >= 10 ? learned[key] : null;
    const minutes = override ? override.minutes : measured ? (setting.minutes * 5 + measured.average * measured.count) / (5 + measured.count) : setting.minutes;
    const probability = measured && measured.observations >= 10 && setting.probability < 1
      ? (setting.probability * 10 + measured.count) / (10 + measured.observations) : setting.probability;
    return [{ key, label: override && !event.airport ? label.replace("Airport ", "") : label, travel, minutes, probability,
      min: override || measured ? minutes : setting.min, max: override || measured ? minutes : setting.max }];
  });
}

function makeEvent(trip, phase, at, config, learned, { predicted = false, cleaned = false, fueled = false, prepared = false, outstanding = false, hour = null } = {}) {
  const departing = phase === "departure";
  const event = {
    at, phase, predicted, outstanding, cleaned, fueled, prepared, tripId: trip.id, vehicleId: String(trip.vehicle_id), vehicle: trip.vehicle_name,
    location: departing ? trip.pickup_location : trip.return_location,
    airport: departing ? trip.departureAirport : trip.returnAirport,
    hour: hour ?? local(at).hour,
    earliest: departing ? at - config.prepHours * HOUR : at,
    deadline: departing ? at : at + config.returnHours * HOUR,
  };
  event.activities = activitiesFor(event, config, learned);
  return event;
}
function activityMinutes(activity, random) {
  if (!random) return activity.minutes * activity.probability;
  if (activity.probability < 1 && random() >= activity.probability) return 0;
  if (activity.min === activity.max) return activity.minutes;
  const fraction = (activity.minutes - activity.min) / (activity.max - activity.min);
  const draw = random();
  return draw < fraction
    ? activity.min + Math.sqrt(draw * (activity.max - activity.min) * (activity.minutes - activity.min))
    : activity.max - Math.sqrt((1 - draw) * (activity.max - activity.min) * (activity.max - activity.minutes));
}

function buildWork(events, random) {
  return events.flatMap(event => event.activities.flatMap(activity => {
    const minutes = activityMinutes(activity, random);
    if (!minutes) return [];
    // Travel is anchored to the guest handoff. Local work may move within its window.
    const fixed = activity.travel;
    const earliest = fixed && event.phase === "departure" ? event.at - minutes * 60000 : event.earliest;
    const deadline = fixed ? earliest + minutes * 60000 : event.deadline;
    return [{ ...event, activity: activity.label, minutes, earliest, deadline, fixed, travel: activity.travel,
      conditional: activity.probability < 1 }];
  }));
}
function allocateWork(work, calendar, contingency, capture = false) {
  const { slots, days, first } = calendar;
  const occupied = new Uint8Array(slots.length);
  const blank = () => ({ total: 0, fixed: 0, conditional: 0, additional: 0, travel: 0, airportTravel: 0,
    conflict: false, hours: Array(24).fill(0), peak: 0 });
  const results = days.map(blank);
  const reportDays = days.map(blank);
  const planned = [];
  const ordered = work.sort((a, b) => Number(b.fixed) - Number(a.fixed) || a.deadline - b.deadline);
  for (const item of ordered) {
    const length = item.fixed ? Math.ceil((item.deadline - first) / SLOT) - Math.floor((item.earliest - first) / SLOT) : Math.ceil(item.minutes / 15);
    const buffer = Math.ceil(contingency / 15);
    const start = Math.max(0, (item.fixed ? Math.floor : Math.ceil)((item.earliest - first) / SLOT));
    const end = Math.min(slots.length - length, (item.fixed ? Math.ceil : Math.floor)((item.deadline - first) / SLOT) - length);
    let selected = -1;
    // Preparations closest to departure leave earlier capacity free for urgent returns.
    const reverse = item.phase === "departure" && !item.fixed;
    const minutesAt = (placement, offset) => item.fixed
      ? Math.max(0, Math.min(first + (placement + offset + 1) * SLOT, item.deadline) -
        Math.max(first + (placement + offset) * SLOT, item.earliest)) / 60000
      : Math.max(0, Math.min(15, item.minutes - offset * 15));
    for (let position = reverse ? end : start; position >= start && position <= end; position += reverse ? -1 : 1) {
      let fits = true;
      let currentDay = -1, dayMinutes = 0;
      for (let offset = 0; offset < length + buffer && position + offset < slots.length; offset++) {
        const slot = slots[position + offset];
        if (occupied[position + offset] || (offset < length && !slot.open)) { fits = false; break; }
        if (offset < length) {
          if (currentDay !== slot.day) { currentDay = slot.day; dayMinutes = 0; }
          dayMinutes += minutesAt(position, offset);
          if (results[currentDay].total + dayMinutes > days[currentDay].capacity * 60) { fits = false; break; }
        }
      }
      if (fits) { selected = position; break; }
    }
    const placement = selected >= 0 ? selected : Math.max(0, Math.min(slots.length - 1, start));
    if (!slots[placement]) continue;
    if (selected < 0) {
      results[slots[placement].day].conflict = true;
      if (first + placement * SLOT < calendar.reportEnd) reportDays[slots[placement].day].conflict = true;
    }
    for (let offset = 0; offset < length; offset++) {
      const slotIndex = Math.min(placement + offset, slots.length - 1);
      const slot = slots[slotIndex];
      const minutes = selected < 0 && item.fixed ? Math.max(0, Math.min(15, item.minutes - offset * 15)) : minutesAt(placement, offset);
      if (minutes === 0) continue;
      const day = results[slot.day];
      day.total += minutes;
      day[item.predicted ? "additional" : item.conditional ? "conditional" : "fixed"] += minutes;
      if (item.travel) day.travel += minutes;
      if (item.travel && item.airport) day.airportTravel += minutes;
      day.hours[slot.hour] += minutes;
      day.peak = Math.max(day.peak, day.hours[slot.hour]);
      const visible = Math.min(minutes, Math.max(0, (calendar.reportEnd - first - slotIndex * SLOT) / 60000));
      const reportDay = reportDays[slot.day];
      reportDay.total += visible;
      reportDay[item.predicted ? "additional" : item.conditional ? "conditional" : "fixed"] += visible;
      if (item.travel) reportDay.travel += visible;
      if (item.travel && item.airport) reportDay.airportTravel += visible;
      reportDay.hours[slot.hour] += visible;
    }
    if (selected >= 0) occupied.fill(1, selected, selected + length + buffer);
    if (capture) {
      const { activities, ...entry } = item;
      planned.push({ ...entry, assigned: selected >= 0 ? first + selected * SLOT : null, conflict: selected < 0 });
    }
  }
  return { results, planned, reportDays };
}

function runForecast(input, options = {}) {
  const now = Number(input.now);
  const horizon = options.horizon || "14d";
  const period = options.period || "all";
  check(HORIZONS.includes(horizon) && PERIODS.includes(period), "Invalid forecast or history horizon.");
  const config = normalizeConfig(input.config);
  const scenario = options.scenario || {};
  const cleaned = new Set((scenario.cleaned || []).map(String));
  const snoozed = new Set((scenario.snoozed || []).map(String));
  const scenarioConfig = scenario.config ? normalizeConfig({ ...config, ...scenario.config }) : config;
  const learned = summarizeActuals((input.actuals || []).filter(row => timestamp(row.worked_at) <= now));
  const trips = normalizeTrips(input.trips);
  const vehicles = input.vehicles.map(vehicle => ({ ...vehicle, id: String(vehicle.id) }));
  const fleetSize = vehicles.filter(vehicle => vehicle.eligible).length;
  const overdue = new Set(trips.filter(trip => !trip.canceled && !trip.closed_out &&
    trip.workflow_stage === "in_progress" && trip.end <= now && !Number.isFinite(trip.actualEnd)).map(trip => trip.vehicle_id));
  const eligible = vehicles.filter(vehicle => vehicle.eligible && !vehicle.blocked && !overdue.has(vehicle.id) && !snoozed.has(vehicle.id) &&
    !scenarioConfig.listingRules[vehicle.id]?.snoozed);
  const inferredRules = eligible.filter(vehicle => !scenarioConfig.listingRules[vehicle.id]?.confirmed).length;
  const listingRules = new Map(eligible.map(vehicle => [vehicle.id, scenarioConfig.listingRules[vehicle.id]?.confirmed
    ? scenarioConfig.listingRules[vehicle.id]
    : { advanceHours: 0, minHours: 0, maxHours: Infinity, bufferHours: 0, airport: true, blackoutDates: [] }]));
  const returnedStages = new Set(["check_in", "turnaround", "awaiting_expenses", "complete"]);
  const pending = trips.filter(trip => !trip.canceled && trip.end > now &&
    !Number.isFinite(trip.actualEnd) && !trip.closed_out && !returnedStages.has(trip.workflow_stage));
  const intervals = new Map(vehicles.map(vehicle => {
    const reservations = pending.filter(trip => trip.vehicle_id === vehicle.id).map(trip => [trip.start, trip.end]);
    const last = trips.filter(trip => trip.vehicle_id === vehicle.id && !trip.canceled && (trip.actualEnd || trip.end) <= now)
      .reduce((latest, trip) => Math.max(latest, trip.actualEnd || trip.end), 0);
    if (last) reservations.push([last, last]);
    return [vehicle.id, reservations];
  }));
  const predictionIdle = eligible.filter(vehicle => !(intervals.get(vehicle.id) || []).some(([a, b]) => a <= now && b > now));
  // This inventory count is independent of permission to predict a new booking.
  const unbookedIdle = vehicles.filter(vehicle => vehicle.eligible && !overdue.has(vehicle.id) &&
    !pending.some(trip => trip.vehicle_id === vehicle.id));
  const end = bounds(now, horizon);
  const weekEnd = bounds(now, "7d");
  const simulationEnd = Math.max(end, weekEnd, now + 168 * HOUR) + scenarioConfig.prepHours * HOUR;
  const calendar = prepareCalendar(now, simulationEnd, scenarioConfig);
  calendar.reportEnd = end;
  const visibleDays = calendar.days.filter(day => day.start < end);
  const history = historyAnalysis({ trips, vehicles, now, period, config, learned });
  const departureSamples = history.samples.reduce((total, day) => total + day.launches.filter(trip => (trip.actualEnd || trip.end) <= now).length, 0);
  const demandModel = history.samples.length < 14 || departureSamples < 5 ? null :
    history.lead.count >= 5 ? "bookings" : "weekday_departures";
  const adequate = demandModel !== null;
  const usesDepartures = demandModel === "weekday_departures";
  const exposureKnown = history.samples.some(day => day.exposure > 0);
  const plan = [];
  for (const trip of pending) {
    if (trip.start >= now && trip.start < simulationEnd) {
      plan.push(makeEvent(trip, "departure", trip.start, scenarioConfig, learned, {
        prepared: trip.workflow_stage === "ready_for_handoff" ||
          (cleaned.has(trip.vehicle_id) && !pending.some(other => other.vehicle_id === trip.vehicle_id && other.start < trip.start)),
      }));
    }
    if (trip.end >= now && trip.end < simulationEnd) {
      plan.push(makeEvent(trip, "return", trip.end, scenarioConfig, learned, {
        cleaned: cleaned.has(trip.vehicle_id) && trip.start <= now,
      }));
    }
  }
  for (const trip of trips) {
    if (overdue.has(trip.vehicle_id) && trip.workflow_stage === "in_progress" && !trip.canceled && !trip.closed_out &&
        trip.end <= now && !Number.isFinite(trip.actualEnd)) {
      plan.push(makeEvent(trip, "return", now, scenarioConfig, learned, { outstanding: true }));
    }
  }
  // Existing readiness tasks refer to the previous return, and are only added for idle cars.
  for (const vehicle of vehicles) {
    if (cleaned.has(vehicle.id) || overdue.has(vehicle.id) || pending.some(trip => trip.vehicle_id === vehicle.id && trip.start <= now)) continue;
    if (!vehicle.needs_cleaning && !vehicle.needs_fuel && !vehicle.needs_inspection) continue;
    const next = pending.filter(trip => trip.vehicle_id === vehicle.id).sort((a, b) => a.start - b.start)[0];
    const event = makeEvent({ vehicle_id: vehicle.id, vehicle_name: vehicle.name }, "return", now, scenarioConfig, learned, { outstanding: true });
    if (next) event.deadline = Math.min(event.deadline, next.start);
    event.activities = event.activities.filter(item => (vehicle.needs_cleaning && item.key === "interior") ||
      (vehicle.needs_fuel && item.key === "fuel") || (vehicle.needs_inspection && item.key === "returnInspection"))
      .map(item => ({ ...item, probability: 1 }));
    plan.push(event);
  }
  const committed = allocateWork(buildWork(plan), calendar, scenarioConfig.contingencyMinutes, true);
  const samples = visibleDays.map(() => ({ labor: [], hourly: [], extra: 0, travel: 0, departures: 0, returns: 0,
    airport: 0, over: 0, conflicts: 0, additionalDepartures: 0, additionalReturns: 0, additionalAirport: 0, additionalAirportDeliveries: 0,
    bookings: 0, potential: 0, scheduled: 0, conditional: 0 }));
  const surgeWindows = [24, 48, 72, 168];
  const surge = surgeWindows.map(hours => ({ hours, thresholds: [0, 0, 0, 0], all: 0, bookings: 0 }));
  const distribution = new Map();
  const vehicleTotals = new Map(eligible.map(vehicle => [vehicle.id, { booked: 0, departed: 0, minutes: 0 }]));
  const week = [];
  let illustrative = [];
  let weekTravel = 0, weekAdditional = 0, departureVolume = 0;
  const hasLaunchExposure = history.samples.some(day => day.launchExposure > 0);
  const demandDays = hasLaunchExposure ? history.samples.filter(day => day.launchExposure > 0 || day.launches.length > 0) : history.samples;
  const sampler = buildDemandSampler(demandDays, { observations: day => day.launches, exposure: day => day.launchExposure });
  const leadTimes = history.samples.flatMap(day => day.bookings.map(trip => trip.requestedStart - trip.booked));
  // Booking arrivals today can generate departures beyond the displayed workload horizon.
  const bookingLookaheadDays = usesDepartures ? 0 : Math.min(365, Math.ceil(quantile(leadTimes, 0.95) / (24 * HOUR)));
  const demandEnd = simulationEnd + bookingLookaheadDays * 24 * HOUR;
  const forecastDays = [...calendar.days];
  for (let date = local(calendar.days.at(-1).start).plus({ days: 1 }); date.toMillis() < demandEnd; date = date.plus({ days: 1 })) {
    forecastDays.push({ start: date.toMillis(), weekday: date.weekday, date: date.toISODate() });
  }
  const workOrigins = forecastDays.map(day => sampler.forDay(day));
  const committedByDay = forecastDays.map(day => pending.filter(trip => trip.start >= Math.max(day.start, now) &&
    trip.start < local(day.start).plus({ days: 1 }).toMillis()).length);
  const vehicleDemand = new Map();
  for (const sample of history.samples.slice(-180)) {
    for (const trip of sample.launches) vehicleDemand.set(trip.vehicle_id, (vehicleDemand.get(trip.vehicle_id) || 0) + 1);
  }
  const averageDemand = Math.max(1, mean(eligible.map(vehicle => vehicleDemand.get(vehicle.id) || 0)));
  const cancellation = config.useHistoricalCancellation && history.reservations >= 20
    ? Math.min(0.25, history.cancellations / history.reservations) : 0;
  const seed = options.seed ?? 63523583;
  const blackoutCache = new Map();
  for (const vehicle of eligible) {
    blackoutCache.set(vehicle.id, listingRules.get(vehicle.id).blackoutDates.map(date => {
      const value = DateTime.fromISO(date, { zone: ZONE });
      return [value.toMillis(), value.plus({ days: 1 }).toMillis()];
    }));
  }
  const eventHours = new Map(calendar.slots.map((slot, index) => [calendar.first + index * SLOT, slot.hour]));
  // Keep long-horizon reports within the worker's memory and latency budget.
  const n = Math.min(scenarioConfig.iterations, Math.max(100, Math.floor(60000 / forecastDays.length)));
  for (let iteration = 0; iteration < n; iteration++) {
    const random = randomSource(seed + Math.imul(iteration, 2654435761));
    const workRandom = randomSource((seed ^ 0x9e3779b9) + Math.imul(iteration, 1597334677));
    const additions = [];
    const available = new Map(eligible.map(vehicle => [vehicle.id, [...(intervals.get(vehicle.id) || [])]]));
    if (adequate && fleetSize && !options.committedOnly) {
      for (let dayIndex = 0; dayIndex < forecastDays.length; dayIndex++) {
        const sample = workOrigins[dayIndex].draw(random);
        if (!sample) continue;
        const day = forecastDays[dayIndex];
        const multiplier = sample.launchExposure > 0 ? fleetSize / sample.launchExposure : 1;
        const observations = sample.launches;
        const volume = observations.length * multiplier;
        const total = Math.floor(volume) + Number(random() < volume % 1);
        // A historical day represents total launch demand, including bookings already secured.
        const count = Math.max(0, total - committedByDay[dayIndex]);
        let remaining = count;
        for (let booking = 0; booking < total && remaining > 0; booking++) {
          const draw = observations[Math.floor(random() * observations.length)];
          const start = day.start + Math.floor(((draw.actualStart || draw.start) - sample.start) / SLOT) * SLOT;
          const lead = Number.isFinite(draw.booked) && draw.requestedStart >= draw.booked
            ? draw.requestedStart - draw.booked : leadTimes[Math.floor(random() * leadTimes.length)];
          const created = usesDepartures ? null : start - (Number.isFinite(lead) ? lead : 0);
          const duration = (draw.actualEnd || draw.end) - (draw.actualStart || draw.start);
          const finish = start + Math.ceil(duration / SLOT) * SLOT;
          if (start < now || start >= demandEnd || (created !== null && created < now)) continue;
          remaining--;
          if (samples[dayIndex]) samples[dayIndex].potential++;
          const compatible = eligible.filter(vehicle => {
            const rule = listingRules.get(vehicle.id);
            return start - (created ?? now) >= rule.advanceHours * HOUR &&
              finish - start >= rule.minHours * HOUR && finish - start <= rule.maxHours * HOUR &&
              ((!draw.departureAirport && !draw.returnAirport) || rule.airport) &&
              !blackoutCache.get(vehicle.id).some(([a, b]) => start < b && finish > a) &&
              !available.get(vehicle.id).some(([a, b]) => start < b + rule.bufferHours * HOUR && finish + rule.bufferHours * HOUR > a);
          });
          if (!compatible.length) continue;
          const weights = compatible.map(vehicle => {
            const count = vehicleDemand.get(vehicle.id) || 0;
            return count < 10 ? 1 : Math.max(0.5, Math.min(2, (count + 10 * averageDemand) / (11 * averageDemand)));
          });
          let chance = random() * weights.reduce((a, b) => a + b, 0);
          const vehicle = compatible.find((_, index) => (chance -= weights[index]) < 0) || compatible.at(-1);
          available.get(vehicle.id).push([start, finish]);
          const trip = { vehicle_id: vehicle.id, vehicle_name: vehicle.name,
            pickup_location: draw.pickup_location || (draw.departureAirport ? "Airport" : "Local"),
            return_location: draw.return_location || (draw.returnAirport ? "Airport" : "Local"),
            departureAirport: draw.departureAirport, returnAirport: draw.returnAirport };
          additions.push({ vehicle, created, start, finish, trip });
        }
      }
    }
    const extraEvents = additions.flatMap(({ trip, start, finish }) => [
      ...(start < simulationEnd ? [makeEvent(trip, "departure", start, scenarioConfig, learned, { predicted: true, hour: eventHours.get(start) })] : []),
      ...(finish < simulationEnd ? [makeEvent(trip, "return", finish, scenarioConfig, learned, { predicted: true, hour: eventHours.get(finish) })] : []),
    ]);
    const retained = new Map();
    const scenarioPlan = cancellation ? plan.filter(event => {
      if (event.outstanding || !event.tripId || !plan.some(other => other.phase === "departure" && other.tripId === event.tripId)) return true;
      if (!retained.has(event.tripId)) retained.set(event.tripId, workRandom() >= cancellation);
      return retained.get(event.tripId);
    }) : plan;
    const allocation = allocateWork(buildWork([...scenarioPlan, ...extraEvents], workRandom), calendar, scenarioConfig.contingencyMinutes);
    const result = allocation.results;
    let weeklyMinutes = 0;
    for (let i = 0; i < result.length; i++) {
      const outcome = allocation.reportDays[i];
      if (calendar.days[i].start < weekEnd) {
        weeklyMinutes += result[i].total;
        weekTravel += result[i].airportTravel;
        weekAdditional += result[i].additional;
      }
      const bucket = samples[i];
      if (!bucket) continue;
      bucket.labor.push(outcome.total / 60); bucket.hourly.push(outcome.hours);
      bucket.extra += outcome.additional; bucket.travel += outcome.travel;
      bucket.scheduled += outcome.fixed; bucket.conditional += outcome.conditional;
      bucket.over += Number(outcome.total > calendar.days[i].capacity * 60);
      bucket.conflicts += Number(outcome.conflict);
    }
    week.push(weeklyMinutes / 60);
    for (const event of [...scenarioPlan, ...extraEvents]) {
      const index = calendar.index(event.at);
      const sample = samples[index];
      if (!sample || event.at >= end || event.outstanding) continue;
      sample[event.phase === "departure" ? "departures" : "returns"]++;
      if (event.airport) sample.airport++;
      if (event.predicted) {
        sample[event.phase === "departure" ? "additionalDepartures" : "additionalReturns"]++;
        if (event.airport) sample.additionalAirport++;
        if (event.airport && event.phase === "departure") sample.additionalAirportDeliveries++;
      }
    }
    for (const addition of additions) {
      if (addition.created === null) continue;
      const index = calendar.index(addition.created);
      if (samples[index] && addition.created < end) samples[index].bookings++;
    }
    const selected = additions.filter(item => item.start < end);
    if (!illustrative.length && selected.length) {
      illustrative = allocateWork(buildWork([...plan, ...extraEvents]), calendar, scenarioConfig.contingencyMinutes, true)
        .planned.filter(item => item.predicted && item.at < end);
    }
    departureVolume += selected.length;
    distribution.set(selected.length, (distribution.get(selected.length) || 0) + 1);
    for (const vehicle of eligible) {
      const record = vehicleTotals.get(vehicle.id);
      record.booked += Number(additions.some(item => item.vehicle.id === vehicle.id && item.created !== null && item.created < end));
      record.departed += Number(selected.some(item => item.vehicle.id === vehicle.id));
      record.minutes += extraEvents.filter(event => event.vehicleId === vehicle.id && event.at < end)
        .reduce((sum, event) => sum + event.activities.reduce((total, activity) => total + activityMinutes(activity), 0), 0);
    }
    surge.forEach(bucket => {
      const limit = now + bucket.hours * HOUR;
      const departures = additions.filter(item => item.start < limit);
      bucket.bookings += additions.filter(item => item.created !== null && item.created < limit).length;
      bucket.thresholds = bucket.thresholds.map((value, index) => value + Number(departures.length > index));
      bucket.all += Number(predictionIdle.length > 0 && predictionIdle.every(vehicle => departures.some(item => item.vehicle.id === vehicle.id)));
    });
  }
  const daily = visibleDays.map((day, i) => {
    const sample = samples[i], original = committed.reportDays[i];
    const confidence = !adequate ? "Committed only" : !eligible.length ? "No feasible vehicles" : history.lead.count < 30 || !exposureKnown || inferredRules ? "Limited" : "Moderate";
    return { ...day, confirmed: round(original.fixed / 60), conditional: round(original.conditional / 60),
      additional: round(sample.extra / n / 60), expected: round(mean(sample.labor)),
      expectedScheduled: round(sample.scheduled / n / 60), expectedConditional: round(sample.conditional / n / 60),
      additionalDepartures: round(sample.additionalDepartures / n), additionalReturns: round(sample.additionalReturns / n),
      additionalAirport: round(sample.additionalAirport / n), additionalBookings: usesDepartures ? null : round(sample.bookings / n),
      additionalAirportDeliveries: round(sample.additionalAirportDeliveries / n),
      unconstrainedDepartures: round(sample.potential / n), committedDepartures: committedByDay[i],
      historicalDepartures: round(workOrigins[i].rate * (hasLaunchExposure ? fleetSize : 1)),
      demandDrivers: workOrigins[i].sources, holiday: workOrigins[i].holiday,
      historicalLabor: history.weekdays[day.weekday - 1].average,
      percentiles: Object.fromEntries([10, 50, 75, 90, 95].map(p => [p, round(quantile(sample.labor, p / 100))])),
      departures: round(sample.departures / n), returns: round(sample.returns / n), airport: round(sample.airport / n),
      travel: round(sample.travel / n / 60), active: round((mean(sample.labor) - sample.travel / n / 60)), over: sample.over / n, conflict: sample.conflicts / n, confidence,
      available: eligible.filter(vehicle => !intervals.get(vehicle.id).some(([a, b]) => a <= Math.max(day.start, now) && b > Math.max(day.start, now))).length,
      confirmedHours: original.hours, expectedHours: original.hours.map((_, hour) => round(mean(sample.hourly.map(hours => hours[hour])))),
      highHours: original.hours.map((_, hour) => quantile(sample.hourly.map(hours => hours[hour]), 0.9)),
    };
  });
  const fleet = vehicles.filter(vehicle => vehicle.eligible).map(vehicle => {
    const entries = intervals.get(vehicle.id) || [];
    const isRented = entries.some(([a, b]) => a <= now && b > now);
    const next = entries.map(([a]) => a).filter(a => a > now).sort((a, b) => a - b)[0];
    const last = trips.filter(trip => trip.vehicle_id === vehicle.id && !trip.canceled && (trip.actualEnd || trip.end) <= now)
      .reduce((latest, trip) => Math.max(latest, trip.actualEnd || trip.end), 0);
    const rule = listingRules.get(vehicle.id) || scenarioConfig.listingRules[vehicle.id];
    const totals = vehicleTotals.get(vehicle.id);
    const ready = vehicle.blocked ? "Maintenance or unavailable" : snoozed.has(vehicle.id) || rule?.snoozed ? "Snoozed" : isRented ? "Rented" :
      cleaned.has(vehicle.id) ? "Ready in scenario" : vehicle.needs_cleaning ? "Needs cleaning" : vehicle.needs_fuel ? "Needs refueling" :
      vehicle.needs_inspection ? "Needs inspection" : vehicle.ready ? "Ready for handoff" : "Readiness unverified";
    let earliest = totals ? now + rule.advanceHours * HOUR : null;
    if (earliest != null) {
      const blocked = [...entries.map(([a, b]) => [a - rule.bufferHours * HOUR, b + rule.bufferHours * HOUR]), ...blackoutCache.get(vehicle.id)]
        .sort((a, b) => a[0] - b[0]);
      for (const [a, b] of blocked) if (earliest < b && earliest + rule.minHours * HOUR > a) earliest = b;
    }
    return { id: vehicle.id, name: vehicle.name, readiness: ready, idleHours: !isRented && last ? round((now - last) / HOUR) : null,
      next: next ?? null, earliest, booking: totals && demandModel === "bookings" ? totals.booked / n : null,
      departure: totals && adequate ? totals.departed / n : null, labor: totals && adequate ? round(totals.minutes / n / 60) : null };
  });
  const consolidation = plan.filter(event => event.airport && event.phase === "departure").flatMap(departure =>
    plan.filter(event => event.airport && event.phase === "return" && Math.abs(event.at - departure.at) <= 2 * HOUR)
      .map(returned => ({ departure: departure.vehicle, return: returned.vehicle, at: departure.at,
        potentialMinutes: Math.floor(Math.min(scenarioConfig.activities.delivery.minutes, scenarioConfig.activities.retrieval.minutes) / 2) })));
  const historical = { ...history };
  delete historical.samples;
  return { generatedAt: new Date(now).toISOString(), horizon, period, scenario: Boolean(options.scenario), seed, iterations: n,
    daily, fleet, history: { ...historical, demandValidation: sampler.scores }, actuals: learned, activities: ACTIVITIES,
    timeline: committed.planned.filter(item => (item.assigned ?? item.earliest) < end).sort((a, b) => (a.assigned ?? a.earliest) - (b.assigned ?? b.earliest)),
    committedDepartures: plan.filter(item => item.phase === "departure" && item.at < end).map(({ at, tripId }) => ({ at, tripId })),
    illustrative: illustrative.sort((a, b) => (a.assigned ?? a.earliest) - (b.assigned ?? b.earliest)),
    consolidation: consolidation.filter(item => item.at < end), distribution: [...distribution].sort(([a], [b]) => a - b).map(([count, total]) => [count, total / n]),
    surge: surge.map(bucket => ({ ...bucket, thresholds: bucket.thresholds.map(value => value / n), all: bucket.all / n, bookings: usesDepartures ? null : round(bucket.bookings / n) })),
    executive: { expected: round(mean(week)), p90: round(quantile(week, 0.9)),
      additional: round(weekAdditional / n / 60),
      committed: round(committed.results.filter((_, i) => calendar.days[i].start < weekEnd).reduce((sum, day) => sum + day.fixed + day.conditional, 0) / 60),
      idle: unbookedIdle.length, airportHours: round(weekTravel / n / 60), departureVolume: round(departureVolume / n),
      busiest: daily.reduce((a, b) => !a || b.expected > a.expected ? b : a, null)?.date,
      riskiest: daily.reduce((a, b) => !a || Math.max(b.over, b.conflict) > Math.max(a.over, a.conflict) ? b : a, null)?.date,
      violations: daily.filter(day => day.over >= 0.5).length, conflicts: daily.filter(day => day.conflict >= 0.5).length },
    coverage: { adequate, demandModel, departureSamples, exposureKnown, eligible: eligible.length, predictionIdle: predictionIdle.length,
      sample: history.lead.count, cancellation, inferredRules, censoredHistoryDays: history.samples.length - demandDays.length, bookingLookaheadDays,
      missingLocations: plan.filter(event => event.at < end && !event.outstanding && !event.location).length,
      unlinked: pending.filter(trip => !trip.vehicle_id && trip.start < end).length,
      predictionAvailable: adequate },
  };
}

function reconstructTrips(rows, cutoff) {
  return rows.flatMap(row => {
    const booked = timestamp(row.booked_at);
    const end = timestamp(row.returned_at || row.trip_end);
    if (!Number.isFinite(booked)) {
      // Undated reservations are useful only after their observed rental has ended.
      return end < cutoff ? [row] : [];
    }
    if (booked > cutoff) return [];
    const canceledAt = timestamp(row.canceled_at || row.cancellation_observed_at);
    if (Number.isFinite(canceledAt) && canceledAt <= cutoff) return [];
    // For a future trip with an undated cancellation, its final status was not known at the cutoff.
    if (!Number.isFinite(canceledAt) && /cancel/i.test(`${row.status} ${row.workflow_stage}`) && end < cutoff) return [row];
    const versions = (row.booking_versions || []).filter(version => timestamp(version.at) <= cutoff);
    const latest = versions.reduce((state, version) => ({ ...state, ...Object.fromEntries(Object.entries(version).filter(([, value]) => value != null && value !== "")) }), {});
    const start = latest.start || row.original_start;
    const finish = latest.end || row.original_end;
    if (!start || !finish) return end < cutoff ? [row] : [];
    const returned = timestamp(row.returned_at) <= cutoff ? row.returned_at : null;
    return [{ ...row, trip_start: start, trip_end: finish, returned_at: returned,
      started_at: timestamp(row.started_at) <= cutoff ? row.started_at : null,
      pickup_location: latest.pickup || row.original_pickup || null,
      return_location: latest.return || row.original_return || null,
      canceled_at: null, status: null, closed_out: false,
      changed: versions.length > 1, extended: timestamp(finish) > timestamp(row.original_end),
      workflow_stage: returned ? "complete" : null }];
  });
}

function backtestForecast(input) {
  const now = Number(input.now);
  const leads = [1, 3, 7, 14, 30];
  const dates = input.trips.map(row => timestamp(row.trip_start)).filter(Number.isFinite);
  const first = Math.min(...dates);
  const config = { ...input.config, iterations: 100, listingRules: {}, overrides: {}, autoLearn: false, useHistoricalCancellation: false };
  const results = leads.map(lead => ({ lead, count: 0, departureError: 0, departureBias: 0, returnError: 0, committedError: 0,
    bookingError: 0, bookingBias: 0, bookingDays: 0, laborError: 0, laborBias: 0, committedLaborError: 0, capacityAccuracy: 0, committedCapacityAccuracy: 0,
    p90Coverage: 0, measuredDays: 0, measuredError: 0, measuredP90Coverage: 0 }));
  const complete = normalizeTrips(input.trips).filter(trip => !trip.canceled);
  let usableOrigins = 0;
  // One simulation per origin, scored at five lead times. Every training cutoff precedes its test dates.
  for (let offset = 32; offset <= 32 + 7 * 14; offset += 14) {
    const cutoff = local(now).startOf("day").minus({ days: offset }).toMillis();
    if (cutoff - first < 14 * 24 * HOUR) continue;
    const known = reconstructTrips(input.trips, cutoff);
    const vehicles = input.vehicles.flatMap(vehicle => {
      const observed = known.some(trip => String(trip.vehicle_id) === String(vehicle.id));
      const acquired = timestamp(vehicle.onboarding_date);
      const retired = timestamp(vehicle.retired_at);
      if (!(Number.isFinite(acquired) ? acquired <= cutoff : observed) || (Number.isFinite(retired) && retired <= cutoff)) return [];
      return [{ ...vehicle, eligible: true, blocked: false, ready: false, needs_cleaning: false, needs_fuel: false, needs_inspection: false }];
    });
    const actuals = (input.actuals || []).filter(row => timestamp(row.worked_at) < cutoff);
    const forecast = runForecast({ now: cutoff, vehicles, trips: known, actuals, config }, { horizon: "60d", period: "all" });
    if (!forecast.coverage.adequate) continue;
    usableOrigins++;
    const realized = complete.filter(trip => (trip.actualEnd || trip.end) > cutoff && (trip.actualStart || trip.start) < cutoff + 32 * 24 * HOUR)
      .map(trip => ({ ...trip, trip_start: new Date(trip.actualStart || trip.start).toISOString(),
        trip_end: new Date(trip.actualEnd || trip.end).toISOString(), workflow_stage: null, closed_out: false, returned_at: null, started_at: null }));
    const actualSchedule = runForecast({ now: cutoff, vehicles, trips: realized, config }, { horizon: "60d", period: "all", committedOnly: true });
    for (const stats of results) {
      const day = forecast.daily[stats.lead];
      const actual = actualSchedule.daily[stats.lead];
      if (!day || !actual) continue;
      const departures = complete.filter(trip => local(trip.actualStart || trip.start).toISODate() === day.date).length;
      const returns = complete.filter(trip => local(trip.actualEnd || trip.end).toISODate() === day.date).length;
      const bookings = complete.filter(trip => Number.isFinite(trip.booked) && local(trip.booked).toISODate() === day.date).length;
      stats.count++;
      stats.departureError += Math.abs(day.departures - departures);
      stats.departureBias += day.departures - departures;
      stats.returnError += Math.abs(day.returns - returns);
      stats.committedError += Math.abs(day.committedDepartures - departures);
      if (day.additionalBookings != null) {
        stats.bookingDays++;
        stats.bookingError += Math.abs(day.additionalBookings - bookings);
        stats.bookingBias += day.additionalBookings - bookings;
      }
      const labor = actual.confirmed + actual.conditional;
      stats.laborError += Math.abs(day.expected - labor);
      stats.laborBias += day.expected - labor;
      stats.committedLaborError += Math.abs(day.confirmed + day.conditional - labor);
      stats.capacityAccuracy += Number((day.over >= 0.5) === (labor > day.capacity));
      stats.committedCapacityAccuracy += Number((day.confirmed + day.conditional > day.capacity) === (labor > day.capacity));
      stats.p90Coverage += Number(labor <= day.percentiles[90]);
      const logged = (input.actuals || []).filter(row => row.status === "completed" && local(timestamp(row.worked_at)).toISODate() === day.date);
      if (logged.length) {
        const hours = logged.reduce((sum, row) => sum + Number(row.minutes), 0) / 60;
        stats.measuredDays++;
        stats.measuredError += Math.abs(day.expected - hours);
        stats.measuredP90Coverage += Number(hours <= day.percentiles[90]);
      }
    }
  }
  return { origins: usableOrigins, datedTrips: complete.filter(trip => Number.isFinite(trip.booked)).length, totalTrips: complete.length,
    rows: results.map(stats => ({ lead: stats.lead, count: stats.count, bookingDays: stats.bookingDays, measuredDays: stats.measuredDays,
      ...Object.fromEntries(["departureError", "departureBias", "returnError", "committedError", "laborError", "laborBias", "committedLaborError", "capacityAccuracy", "committedCapacityAccuracy", "p90Coverage"].map(key => [key, stats.count ? round(stats[key] / stats.count) : null])),
      bookingError: stats.bookingDays ? round(stats.bookingError / stats.bookingDays) : null,
      bookingBias: stats.bookingDays ? round(stats.bookingBias / stats.bookingDays) : null,
      measuredError: stats.measuredDays ? round(stats.measuredError / stats.measuredDays) : null,
      measuredP90Coverage: stats.measuredDays ? round(stats.measuredP90Coverage / stats.measuredDays) : null })) };
}

module.exports = { airport, activitiesFor, makeEvent, summarizeActuals, runForecast, backtestForecast, reconstructTrips, normalizeConfig, defaults, ACTIVITIES, HORIZONS, PERIODS, ZONE, quantile, bounds };

function summarizeActuals(actuals) {
  return Object.fromEntries(Object.keys(ACTIVITIES).map(key => {
    const records = actuals.filter(row => row.activity === key);
    const values = records.filter(row => row.status === "completed").map(row => Number(row.minutes));
    return [key, { count: values.length, observations: records.filter(row => ["completed", "skipped"].includes(row.status)).length,
      average: round(mean(values)), p50: quantile(values, 0.5), p90: quantile(values, 0.9) }];
  }));
}

function historyAnalysis({ trips, vehicles, now, period, config, learned }) {
  const today = local(now).startOf("day");
  const evidence = trips.flatMap(trip => [trip.start, trip.booked].filter(value => Number.isFinite(value) && value < now));
  const earliest = evidence.length ? evidence.reduce((a, b) => Math.min(a, b)) : today.toMillis();
  const observedStart = local(earliest).startOf("day");
  const start = period === "all" ? observedStart : DateTime.max(observedStart, today.minus({ days: Number(period) }));
  const days = new Map();
  for (let date = start; date < today; date = date.plus({ days: 1 })) {
    days.set(date.toISODate(), { weekday: date.weekday, start: date.toMillis(), bookings: [], launches: [], departures: 0, returns: 0,
      airport: 0, total: 0, hours: Array(24).fill(0), events: Array(24).fill(0), exposure: 0, launchExposure: 0, fleetExposure: 0,
      capacity: (config.overrides[date.toISODate()] || config.weekdays[date.weekday - 1]).capacity });
  }
  const bookingHours = Array(24).fill(0), startHours = Array(24).fill(0), returnHours = Array(24).fill(0);
  let cancellations = 0, reservations = 0, actualReturns = 0, actualStarts = 0, changes = 0, extensions = 0;
  let airportDepartures = 0, airportReturns = 0, sameDay = 0;
  const lead = [], duration = [], idle = [];
  const byVehicle = new Map();
  for (const trip of trips) {
    if (!Number.isFinite(trip.start) || !(trip.end > trip.start)) continue;
    const bookDate = Number.isFinite(trip.booked) ? local(trip.booked) : null;
    const bookedDay = bookDate && days.get(bookDate.toISODate());
    if (bookedDay) {
      bookingHours[bookDate.hour]++;
      reservations++;
      if (trip.canceled) cancellations++;
      if (trip.changed) changes++;
      if (trip.extended) extensions++;
      if (!trip.canceled && trip.requestedStart >= trip.booked && trip.requestedEnd > trip.requestedStart) {
        lead.push((trip.requestedStart - trip.booked) / HOUR);
        bookedDay.bookings.push(trip);
      }
    }
    if (trip.canceled) continue;
    const list = byVehicle.get(trip.vehicle_id) || [];
    list.push(trip);
    byVehicle.set(trip.vehicle_id, list);
    for (const [phase, time, actual] of [
      ["departure", trip.actualStart || trip.start, Number.isFinite(trip.actualStart)],
      ["return", trip.actualEnd || trip.end, Number.isFinite(trip.actualEnd)],
    ]) {
      const date = local(time);
      const day = days.get(date.toISODate());
      if (!day) continue;
      const event = makeEvent(trip, phase, time, config, learned, { hour: date.hour });
      const minutes = event.activities.reduce((sum, item) => sum + activityMinutes(item), 0);
      day.total += minutes;
      day.hours[date.hour] += minutes;
      day.events[date.hour]++;
      if (phase === "departure") {
        day.departures++; startHours[date.hour]++; if (actual) actualStarts++;
        const finish = trip.actualEnd || trip.end;
        if (finish > time && (finish < today.toMillis() || actual || trip.workflow_stage === "in_progress")) day.launches.push(trip);
        duration.push((trip.end - trip.start) / HOUR);
        if (event.airport) airportDepartures++;
      } else {
        day.returns++; returnHours[date.hour]++; if (actual) actualReturns++;
        if (event.airport) airportReturns++;
      }
      if (event.airport) day.airport++;
    }
  }
  for (const vehicle of vehicles) {
    const list = (byVehicle.get(vehicle.id) || []).sort((a, b) => a.start - b.start);
    if (!vehicle.eligible && !list.length) continue;
    for (let i = 1; i < list.length; i++) {
      const end = list[i - 1].actualEnd || list[i - 1].end;
      if (end <= list[i].start && list[i].start >= start.toMillis() && list[i].start < today.toMillis()) {
        idle.push((list[i].start - end) / HOUR);
        if (local(end).toISODate() === local(list[i].start).toISODate()) sameDay++;
      }
    }
    // Acquisition and retirement are observed. Historical listing eligibility and downtime are incomplete.
    const acquired = timestamp(vehicle.onboarding_date);
    const retired = timestamp(vehicle.retired_at);
    const firstObserved = list.length ? Math.min(...list.map(trip => trip.start)) : NaN;
    const availableFrom = Number.isFinite(acquired) ? acquired : firstObserved;
    if (!Number.isFinite(availableFrom)) continue;
    for (const day of days.values()) {
      if (day.start + 12 * HOUR < availableFrom || (Number.isFinite(retired) && day.start + 12 * HOUR >= retired)) continue;
      day.fleetExposure++;
      if (!list.some(trip => (trip.actualStart || trip.start) <= day.start &&
        (trip.actualEnd || trip.end) >= day.start + 24 * HOUR)) day.launchExposure++;
      if (!Number.isFinite(acquired)) continue;
      if (!list.some(trip => trip.start <= day.start + 12 * HOUR && trip.end > day.start + 12 * HOUR)) day.exposure++;
    }
  }
  const all = [...days.values()];
  const weekdays = Array.from({ length: 7 }, (_, index) => {
    const sample = all.filter(day => day.weekday === index + 1);
    const hours = sample[0]?.hours.map((_, hour) => round(mean(sample.map(day => day.hours[hour])))) || Array(24).fill(0);
    const labor = sample.map(day => day.total / 60);
    return { weekday: index + 1, days: sample.length, average: round(mean(labor)), median: round(quantile(labor, 0.5)),
      p75: round(quantile(labor, 0.75)), p90: round(quantile(labor, 0.9)), bookings: sample.reduce((s, d) => s + d.bookings.length, 0),
      departures: sample.reduce((s, d) => s + d.departures, 0), returns: sample.reduce((s, d) => s + d.returns, 0),
      airport: sample.reduce((s, d) => s + d.airport, 0), hours, peakHour: hours.indexOf(Math.max(...hours)),
      aboveCapacity: sample.filter(day => day.total > day.capacity * 60).length,
      concurrent: sample.filter(day => day.events.some(count => count > 1)).length,
      exposure: sample.reduce((s, d) => s + d.exposure, 0) };
  });
  const distribution = values => ({ count: values.length, average: values.length ? round(mean(values)) : null,
    p10: round(quantile(values, 0.1)), p50: round(quantile(values, 0.5)), p90: round(quantile(values, 0.9)) });
  const summarizePeriod = sample => {
    const exposure = sample.reduce((sum, day) => sum + day.fleetExposure, 0);
    const departures = sample.reduce((sum, day) => sum + day.departures, 0);
    return { days: sample.length, exposure, departures, returns: sample.reduce((sum, day) => sum + day.returns, 0),
      bookings: sample.reduce((sum, day) => sum + day.bookings.length, 0),
      airport: sample.reduce((sum, day) => sum + day.airport, 0),
      departuresPerVehicleDay: exposure ? round(departures / exposure) : null,
      averageLabor: sample.length ? round(mean(sample.map(day => day.total / 60))) : null };
  };
  const months = Array.from({ length: 12 }, (_, index) => ({ month: index + 1,
    ...summarizePeriod(all.filter(day => local(day.start).month === index + 1)) }));
  const recent = summarizePeriod(all.slice(-30));
  const prior = summarizePeriod(all.slice(-60, -30));
  const utilization = vehicles.flatMap(vehicle => {
    const resident = byVehicle.get(vehicle.id) || [];
    if (!vehicle.eligible && !resident.length) return [];
    const acquired = timestamp(vehicle.onboarding_date);
    const inferred = resident.length ? Math.min(...resident.map(trip => trip.start)) : NaN;
    const from = Math.max(start.toMillis(), Number.isFinite(acquired) ? acquired : inferred);
    const through = Math.min(today.toMillis(), timestamp(vehicle.retired_at) || today.toMillis());
    if (!(through > from)) return [];
    const intervals = resident.map(trip => [Math.max(from, trip.actualStart || trip.start), Math.min(through, trip.actualEnd || trip.end)])
      .filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
    let occupied = 0, last = from;
    for (const [a, b] of intervals) { occupied += Math.max(0, b - Math.max(a, last)); last = Math.max(last, b); }
    return [{ id: vehicle.id, name: vehicle.name, utilization: occupied / (through - from), availableHours: (through - from) / HOUR, occupiedHours: occupied / HOUR }];
  });
  return { samples: all, weekdays, start: start.toISODate(), end: today.toISODate(), reservations, cancellations, changes, extensions,
    actualReturns, actualStarts, airportDepartures, airportReturns, sameDay, bookingHours, startHours, returnHours,
    months, recent, prior, utilization, fleetUtilization: utilization.length ? utilization.reduce((sum, row) => sum + row.occupiedHours, 0) /
      utilization.reduce((sum, row) => sum + row.availableHours, 0) : null,
    lastMinute: lead.length ? lead.filter(hours => hours <= 24).length / lead.length : null,
    lead: distribution(lead), duration: distribution(duration), idle: distribution(idle) };
}
