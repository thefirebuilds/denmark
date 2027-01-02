const { DateTime } = require('luxon');
const { getTripMiles, isTripTollRecovered } = require('../metrics/metricHelpers');
const { classifyExpense, isAirportLocationText } = require('../metrics/businessMetricsService');
const { getOccupancyTrend } = require('../metrics/occupancyTrend');
const zone = 'America/Chicago';
const catalog = {
  identity:
    'vehicles.id links vehicle_aliases.vehicle_id (active aliases), expenses.vehicle_id and vehicle_odometer_history.vehicle_id. Match trips.turo_vehicle_id first. Name fallback only for missing IDs. vehicles.onboarding_date, retired_at, acquisition_cost USD. Never infer ownership from GPS.',
  mileage:
    'vehicle_mileage: lifetime miles between first departure and latest completed return. Guest miles sum measured trip deltas. Operational miles are the residual only with complete coverage. vehicle_odometer_rollups is current, possibly estimated. vehicle_odometer_history.recorded_at is UTC, odometer_miles is miles.',
  reservations:
    'search_trips uses trips.id or reservation_id. Exclude deleted_at, canceled_at and canceled/cancelled status or workflow_stage. returned_at is actual, trip_end scheduled. trip_summary is booked amounts, not cash.',
  finance:
    'search_expenses uses expenses.price + tax USD. Saved Business Metrics reports use metric_period_snapshots.id and vehicle_period_snapshots.snapshot_id. Check exact dates and data confidence. Net profit requires allocated expenses. trip_financial_facts.trip_id links payouts and owner minutes, check coverage.',
  maintenance:
    'vehicle_maintenance uses rule status. maintenance_events.vehicle_vin joins vehicles.vin, performed_at and odometer_miles are service observations. maintenance_tasks.blocks_rental is a blocker, not evidence of actual historical downtime.',
  operations:
    'fleet_operations uses Chicago dates. Idle means currently eligible with no active reservation. Airport delivery uses pickup_location, retrieval uses return_location. Utilization is booked vehicle-days / available vehicle-days. Scheduled workload is not a demand forecast. Never infer downtime from idle days.',
};
const valid = `t.deleted_at IS NULL AND t.canceled_at IS NULL
  AND lower(coalesce(t.status,'')) NOT IN ('canceled','cancelled')
  AND lower(coalesce(t.workflow_stage,'')) NOT IN ('canceled','cancelled')`;
const asDay = (value) => DateTime.fromJSDate(new Date(value), { zone }).toISODate();
const round = (n) => Math.round(n * 100) / 100;
function summarize(v, trips, observations, period = {}) {
  const row = {
    id: v.id,
    vehicle: v.nickname || v.turo_vehicle_name,
    onboarded: v.onboarded || (trips.length ? asDay(trips[0].trip_start) : null),
    onboarding_source: v.onboarded ? 'fleet' : 'first trip',
    units: 'miles',
  };
  const eligible = trips.filter(
    (t) =>
      asDay(t.trip_start) >= (period.start_date || row.onboarded) &&
      (!period.end_date || asDay(t.trip_start) <= period.end_date),
  );
  const finished = eligible
    .filter(
      (t) =>
        t.finished &&
        (!period.end_date || asDay(t.ended) <= period.end_date) &&
        +new Date(t.ended) >= +new Date(t.trip_start),
    )
    .sort((a, b) => new Date(a.ended) - new Date(b.ended) || Number(a.id) - Number(b.id));
  const end = finished.findLast((t) => t.ending_odometer > 0 && !(t.starting_odometer > t.ending_odometer));
  if (!end) return { ...row, limitation: 'No chronologically valid completed trip with an ending odometer.' };
  Object.assign(row, {
    end_date: asDay(end.ended),
    end_miles: end.ending_odometer,
    end_trip: end.id,
    verified: end.mileage_verified,
  });
  const starts = eligible
    .filter((t) => t.starting_odometer > 0 && new Date(t.trip_start) <= new Date(end.ended))
    .map((t) => ({ at: t.trip_start, miles: t.starting_odometer, source: 'trip start', trip: t.id }));
  const priorEnds = finished
    .filter(
      (t) =>
        t.ending_odometer > 0 &&
        new Date(t.ended) < new Date(end.ended) &&
        !(t.starting_odometer > t.ending_odometer),
    )
    .map((t) => ({ at: t.ended, miles: t.ending_odometer, source: 'earlier trip end', trip: t.id }));
  const alternatives = [...observations, ...priorEnds].filter(
    (o) =>
      o.miles > 0 &&
      asDay(o.at) >= (period.start_date || row.onboarded) &&
      new Date(o.at) < new Date(end.ended),
  );
  const start = (
    starts.length &&
    starts[0].trip === eligible[0]?.id &&
    asDay(starts[0].at) === (period.start_date || row.onboarded)
      ? [starts[0]]
      : [...starts, ...alternatives]
  ).sort((a, b) => new Date(a.at) - new Date(b.at))[0];
  if (!start) return { ...row, limitation: 'No starting reading in trip or observation history.' };
  const partial =
    asDay(start.at) !== (period.start_date || row.onboarded) ||
    start.source !== 'trip start' ||
    start.trip !== eligible[0]?.id;
  Object.assign(row, {
    start_date: asDay(start.at),
    start_miles: start.miles,
    start_source: start.source,
    start_trip: start.trip,
    partial,
    newer_incomplete: finished.at(-1)?.id !== end.id,
  });
  if (end.ending_odometer < start.miles)
    return { ...row, limitation: 'Ending odometer below the starting reading. Mileage cannot be verified.' };
  const measured = finished.filter(
    (t) => new Date(t.trip_start) >= new Date(start.at) && new Date(t.ended) <= new Date(end.ended),
  );
  const total = end.ending_odometer - start.miles;
  let guest = 0,
    revenue = 0,
    missing = 0,
    conflicts = 0,
    previous = start.miles;
  for (const t of measured) {
    if (!(t.starting_odometer > 0 && t.ending_odometer >= t.starting_odometer)) {
      missing++;
      continue;
    }
    if (t.starting_odometer < previous || t.ending_odometer > end.ending_odometer) conflicts++;
    previous = t.ending_odometer;
    guest += getTripMiles(t);
    revenue +=
      Number(t.amount || 0) +
      Number(t.fuel_reimbursement_total || 0) +
      (isTripTollRecovered(t) ? Number(t.toll_charged_total ?? t.toll_total ?? 0) : 0);
  }
  const days = (new Date(end.ended) - new Date(start.at)) / 86400000;
  const complete =
    measured.length === finished.length &&
    !missing &&
    !conflicts &&
    guest <= total &&
    start.source === 'trip start';
  return {
    ...row,
    total_miles: total,
    guest_miles: measured.length > missing ? guest : null,
    missing,
    conflicts,
    completed_trips: finished.length,
    measured_trips: measured.length - missing,
    operational_miles: complete ? total - guest : null,
    monthly_miles: days > 0 ? round((total * 365.2425) / 12 / days) : null,
    revenue_usd: round(revenue),
    revenue_per_mile:
      complete && guest && measured.every((t) => t.amount != null) ? round(revenue / guest) : null,
  };
}

async function fleetMileage(client, args, localFinancials = false) {
  const vehicles = (
    await client.query(
      `SELECT id,nickname,turo_vehicle_name,onboarding_date::text AS onboarded
    FROM vehicles v WHERE ($1::text IS NULL OR lower(trim($1)) IN (lower(trim(nickname)), lower(trim(turo_vehicle_name)))
    OR EXISTS (SELECT 1 FROM vehicle_aliases a WHERE a.active AND a.vehicle_id=v.id AND lower(trim(a.alias))=lower(trim($1))))
    ORDER BY id LIMIT 501`,
      [args.vehicle_name],
    )
  ).rows;
  if (args.vehicle_name && vehicles.length !== 1)
    return { match_count: vehicles.length, candidates: vehicles, rows: [] };
  const vehicle_id = args.vehicle_name ? vehicles[0].id : null;
  const trips = (
    await client.query(
      `SELECT match.vehicle_id,t.id,t.trip_start,t.starting_odometer,t.ending_odometer,
    t.mileage_verified,t.amount,t.fuel_reimbursement_total,t.toll_total,t.toll_charged_total,t.toll_review_status,
    t.expense_status,t.completed_at,t.closed_out,t.closed_out_at,t.workflow_stage,
    coalesce(t.returned_at,least(t.trip_end,t.completed_at)) AS ended,
    (t.closed_out OR t.completed_at IS NOT NULL OR lower(t.workflow_stage) IN ('complete','completed','closed')
      OR lower(t.status) IN ('complete','completed','closed')) AND coalesce(t.returned_at,least(t.trip_end,t.completed_at))<=now() AS finished
    FROM trips t JOIN LATERAL (
      SELECT min(v.id) AS vehicle_id FROM vehicles v WHERE v.turo_vehicle_id=t.turo_vehicle_id OR
        (t.turo_vehicle_id IS NULL AND nullif(trim(t.vehicle_name),'') IS NOT NULL AND
          (lower(trim(t.vehicle_name)) IN (lower(trim(v.nickname)),lower(trim(v.turo_vehicle_name)))
          OR EXISTS (SELECT 1 FROM vehicle_aliases a WHERE a.active AND a.vehicle_id=v.id AND lower(trim(a.alias))=lower(trim(t.vehicle_name)))))
      HAVING count(*)=1
    ) match ON true WHERE ${valid} AND t.trip_start<=now() AND ($1::bigint IS NULL OR match.vehicle_id=$1)
    ORDER BY t.trip_start,t.id LIMIT 20001`,
      [vehicle_id],
    )
  ).rows;
  if (trips.length > 20000 || vehicles.length > 500)
    throw Object.assign(Error('Narrow fleet scope'), { code: 'AI_RESULT_TOO_LARGE' });
  const observations = (
    await client.query(
      `WITH bounds AS (
    SELECT v.id,v.vin,coalesce($2::date,v.onboarding_date) AS since FROM vehicles v WHERE $1::bigint IS NULL OR v.id=$1
  ), candidates AS (
    SELECT b.id,h.recorded_at AT TIME ZONE 'UTC' AS at,h.odometer_miles AS miles,h.source
    FROM bounds b JOIN vehicle_odometer_history h ON b.id=h.vehicle_id WHERE h.odometer_miles>0
    UNION ALL SELECT b.id,m.performed_at AT TIME ZONE 'UTC',m.odometer_miles,'maintenance' FROM bounds b
    JOIN maintenance_events m ON b.vin=m.vehicle_vin WHERE m.odometer_miles>0
  ) SELECT DISTINCT ON (c.id) c.* FROM candidates c JOIN bounds b USING(id)
    WHERE (b.since IS NULL OR c.at >= (b.since::timestamp AT TIME ZONE 'America/Chicago'))
    ORDER BY c.id,c.at,c.source`,
      [vehicle_id, args.start_date],
    )
  ).rows;
  const rows = vehicles.map((v) =>
    summarize(
      v,
      trips.filter((t) => String(t.vehicle_id) === String(v.id)),
      observations.filter((o) => String(o.id) === String(v.id)),
      args,
    ),
  );
  if (!localFinancials)
    for (const r of rows) {
      delete r.revenue_usd;
      delete r.revenue_per_mile;
    }
  const one = rows.length === 1 ? rows[0] : null;
  return {
    match_count: rows.length,
    rows,
    period: args,
    guest_trip_miles_from_completed_odometers: one?.guest_miles,
    completed_guest_trips: one?.completed_trips,
    completed_guest_trips_with_valid_odometers: one?.measured_trips,
    basis:
      'Miles including non-guest travel. Monthly averages use 365.2425/12 days. Guest miles are measured trip deltas. End date uses actual return or earlier scheduled end/completion. Partial periods are not lifetime totals.',
  };
}

async function operations(client, args) {
  const { metric, start_date: start, end_date: end } = args;
  if (DateTime.fromISO(end).diff(DateTime.fromISO(start), 'days').days > 3660)
    throw Object.assign(Error('Range too large'), { code: 'AI_INVALID_TOOL_ARGUMENTS' });
  if (metric === 'utilization') {
    await client.query("SET LOCAL TIME ZONE 'America/Chicago'");
    return getOccupancyTrend(client, start, end, 'month');
  }
  if (metric === 'forecast') {
    const { rows } =
      await client.query(`SELECT calculated_at,horizon,history_period,forecast->'daily' AS daily
      FROM operations_forecast_snapshots ORDER BY calculated_at DESC LIMIT 1`);
    return {
      rows,
      basis: 'Latest saved workload forecast only. State its age and scope. Predicted, not confirmed.',
    };
  }
  if (metric === 'maintenance') {
    const { rows } = await client.query(
      `SELECT e.vehicle_id,e.category,e.vendor,e.is_capitalized,e.expense_scope,
      sum(e.price+coalesce(e.tax,0))::text AS usd,count(*)::int AS count FROM expenses e
      WHERE e.date BETWEEN $1::date AND $2::date GROUP BY 1,2,3,4,5 LIMIT 10001`,
      [start, end],
    );
    if (rows.length > 10000) throw Object.assign(Error('Narrow dates'), { code: 'AI_RESULT_TOO_LARGE' });
    const totals = new Map();
    let cents = 0,
      count = 0;
    for (const r of rows.filter((r) => classifyExpense(r) === 'maintenance')) {
      const amount = Math.round(Number(r.usd) * 100);
      cents += amount;
      count += r.count;
      const key = r.expense_scope === 'direct' ? r.vehicle_id : null;
      totals.set(key, (totals.get(key) || 0) + amount);
    }
    return {
      total_usd: cents / 100,
      count,
      rows: Array.from(totals, ([vehicle_id, n]) => ({ vehicle_id, usd: n / 100 })),
      basis:
        'Business Metrics maintenance category, tax and refunds included. Repairs separate. Null vehicle includes unallocated/shared spending. Use matching dates for direct cost per odometer mile.',
    };
  }
  if (metric === 'idle') {
    const { rows } =
      await client.query(`SELECT v.id,v.nickname FROM vehicles v WHERE v.is_active AND v.in_service AND v.trip_eligible
      AND (v.retired_at IS NULL OR v.retired_at>current_date) AND (v.onboarding_date IS NULL OR v.onboarding_date<=current_date)
      AND NOT EXISTS (SELECT 1 FROM maintenance_tasks m WHERE m.vehicle_vin=v.vin AND m.blocks_rental
        AND m.status IN ('open','scheduled','in_progress','deferred'))
      AND NOT EXISTS (SELECT 1 FROM trips t WHERE ${valid}
        AND (t.turo_vehicle_id=v.turo_vehicle_id OR (t.turo_vehicle_id IS NULL AND
          (lower(trim(t.vehicle_name))=lower(trim(v.nickname)) OR EXISTS (SELECT 1 FROM vehicle_aliases a
           WHERE a.vehicle_id=v.id AND a.active AND lower(trim(a.alias))=lower(trim(t.vehicle_name))))))
        AND (t.workflow_stage='in_progress' OR (t.trip_start<=now() AND t.trip_end>now() AND t.returned_at IS NULL)))
      ORDER BY v.nickname`);
    return {
      rows,
      basis:
        'Active eligible vehicles in service without a current booking, ongoing trip or rental blocker. Does not verify physical readiness.',
    };
  }
  const { rows } = await client.query(
    `SELECT t.id, t.pickup_location,t.return_location,
    to_char(t.trip_start AT TIME ZONE 'America/Chicago','YYYY-MM-DD') AS departure,
    to_char(t.trip_end AT TIME ZONE 'America/Chicago','YYYY-MM-DD') AS arrival
    FROM trips t WHERE ${valid} AND ((t.trip_start AT TIME ZONE 'America/Chicago')::date BETWEEN $1 AND $2
      OR (t.trip_end AT TIME ZONE 'America/Chicago')::date BETWEEN $1 AND $2)
    ORDER BY t.trip_start LIMIT 5001`,
    [start, end],
  );
  if (rows.length > 5000) throw Object.assign(Error('Narrow dates'), { code: 'AI_RESULT_TOO_LARGE' });
  const deliveries = rows.filter(
    (t) => t.departure >= start && t.departure <= end && isAirportLocationText(t.pickup_location),
  );
  const retrievals = rows.filter(
    (t) => t.arrival >= start && t.arrival <= end && isAirportLocationText(t.return_location),
  );
  return {
    deliveries: deliveries.length,
    retrievals: retrievals.length,
    delivery_trips: deliveries.slice(0, 50).map((t) => t.id),
    retrieval_trips: retrievals.slice(0, 50).map((t) => t.id),
    basis:
      'Scheduled airport pickups and returns counted separately using Business Metrics location rules. First 50 IDs per category.',
  };
}
module.exports = { catalog, fleetMileage, summarize, operations };
