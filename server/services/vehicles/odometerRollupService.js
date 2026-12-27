const pool = require("../../db");
const { previousTripOdometerSql } = require("../trips/odometerBookends");

const previousTripVehicle = `
  p.turo_vehicle_id = v.turo_vehicle_id
  OR (p.turo_vehicle_id IS NULL AND LOWER(TRIM(p.vehicle_name)) = LOWER(TRIM(v.nickname)))
`;

async function ensureVehicleOdometerRollupTable(client = pool) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.vehicle_odometer_rollups (
      vehicle_id bigint PRIMARY KEY,
      vehicle_vin text NOT NULL,
      odometer_miles integer,
      source text NOT NULL DEFAULT 'unknown',
      source_trip_id bigint,
      source_reservation_id bigint,
      source_trip_start timestamptz,
      estimated_trip_miles numeric(10,1),
      confidence text NOT NULL DEFAULT 'derived',
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      calculated_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_vehicle_odometer_rollups_vin
      ON public.vehicle_odometer_rollups (vehicle_vin)
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS idx_vehicle_odometer_rollups_source_trip
      ON public.vehicle_odometer_rollups (source_trip_id)
      WHERE source_trip_id IS NOT NULL
  `);

  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'vehicle_odometer_rollups_vehicle_id_fkey'
      ) THEN
        ALTER TABLE public.vehicle_odometer_rollups
        ADD CONSTRAINT vehicle_odometer_rollups_vehicle_id_fkey
        FOREIGN KEY (vehicle_id) REFERENCES public.vehicles(id) ON DELETE CASCADE;
      END IF;

      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'vehicle_odometer_rollups_vehicle_vin_fkey'
      ) THEN
        ALTER TABLE public.vehicle_odometer_rollups
        ADD CONSTRAINT vehicle_odometer_rollups_vehicle_vin_fkey
        FOREIGN KEY (vehicle_vin) REFERENCES public.vehicles(vin) ON DELETE CASCADE;
      END IF;
    END $$;
  `);
}

async function refreshVehicleOdometerRollups({
  client = pool,
  vehicleVin = null,
  tripId = null,
} = {}) {
  await ensureVehicleOdometerRollupTable(client);

  const params = [];
  let vehicleFilter = "";
  if (vehicleVin) {
    params.push(String(vehicleVin).trim().toLowerCase());
    vehicleFilter = "AND LOWER(TRIM(v.vin)) = $1";
  }
  if (tripId != null) {
    params.push(tripId);
    vehicleFilter += ` AND EXISTS (
      SELECT 1 FROM trips p WHERE p.id = $${params.length} AND (${previousTripVehicle})
    )`;
  }

  const { rows } = await client.query(
    `
    WITH rollups AS (
      SELECT
        v.id AS vehicle_id,
        v.vin AS vehicle_vin,
        selected.odometer_miles,
        selected.source,
        selected.source_trip_id,
        selected.source_reservation_id,
        selected.source_trip_start,
        selected.estimated_trip_miles,
        selected.confidence,
        jsonb_build_object(
          'vehicle_current_odometer_miles', v.current_odometer_miles,
          'latest_maintenance_odometer_miles', latest_maintenance.odometer_miles,
          'active_trip_estimated_odometer_miles', active_trip_odo.estimated_current_odometer,
          'active_trip_estimated_trip_miles', active_trip_odo.estimated_trip_miles,
          'gps_intervals', active_trip_odo.gps_intervals
        ) AS metadata
      FROM vehicles v
      LEFT JOIN LATERAL (
        SELECT me.odometer_miles, me.performed_at
        FROM maintenance_events me
        WHERE me.vehicle_vin = v.vin
          AND me.odometer_miles IS NOT NULL
        ORDER BY me.performed_at DESC, me.id DESC
        LIMIT 1
      ) latest_maintenance ON TRUE
      LEFT JOIN LATERAL (
        SELECT h.odometer_miles, h.recorded_at, h.is_correction
        FROM vehicle_odometer_history h
        WHERE h.vehicle_id = v.id AND h.source = 'manual'
          AND h.odometer_miles IS NOT NULL AND h.recorded_at <= NOW()
        ORDER BY h.recorded_at DESC, h.id DESC
        LIMIT 1
      ) manual_reading ON TRUE
      LEFT JOIN LATERAL (
        ${previousTripOdometerSql({ vehicle: previousTripVehicle, before: "NOW()" })}
      ) last_trip ON TRUE
      LEFT JOIN LATERAL (
        WITH active_trip AS (
          SELECT
            t.id,
            t.reservation_id,
            COALESCE(NULLIF(t.starting_odometer, 0),
              CASE WHEN manual_reading.recorded_at <= COALESCE(t.trip_start, ti.trip_start)
                AND (prior.ended_at IS NULL OR manual_reading.recorded_at >= prior.ended_at)
                THEN manual_reading.odometer_miles END, prior.ending_odometer) AS starting_odometer,
            COALESCE(t.trip_start, ti.trip_start) AS trip_start,
            CASE WHEN LOWER(t.workflow_stage) = 'check_in'
              THEN LEAST(NOW(), COALESCE(t.returned_at, t.stage_updated_at, t.trip_end))
              ELSE NOW() END AS until_at
          FROM trips t
          LEFT JOIN trip_intelligence ti
            ON ti.id = t.id
          LEFT JOIN LATERAL (
            ${previousTripOdometerSql({
              vehicle: previousTripVehicle,
              before: "COALESCE(t.trip_start, ti.trip_start)",
              exclude: "t.id",
            })}
          ) prior ON TRUE
          WHERE (t.ending_odometer IS NULL OR
            (t.workflow_stage = 'check_in' AND t.ending_odometer < t.starting_odometer))
            AND t.deleted_at IS NULL
            AND t.canceled_at IS NULL
            AND LOWER(COALESCE(t.workflow_stage, '')) IN ('in_progress', 'check_in')
            AND COALESCE(t.trip_start, ti.trip_start) <= NOW()
            AND (last_trip.ended_at IS NULL OR last_trip.ended_at <= COALESCE(t.trip_start, ti.trip_start))
            AND (
              (
                v.turo_vehicle_id IS NOT NULL
                AND t.turo_vehicle_id = v.turo_vehicle_id
              )
              OR (
                t.turo_vehicle_id IS NULL
                AND v.nickname IS NOT NULL
                AND LOWER(TRIM(t.vehicle_name)) = LOWER(TRIM(v.nickname))
              )
            )
          ORDER BY COALESCE(t.trip_start, ti.trip_start) DESC NULLS LAST, t.id DESC
          LIMIT 1
        ),
        tracked_trip AS (
          SELECT a.id, a.reservation_id, a.starting_odometer, a.trip_start, NULL::integer AS ending_odometer, a.until_at
          FROM active_trip a
          UNION ALL
          SELECT t.id, t.reservation_id, NULLIF(t.starting_odometer, 0), t.trip_start,
                 t.ending_odometer, last_trip.ended_at
          FROM trips t
          WHERE t.id = last_trip.id AND NOT EXISTS (SELECT FROM active_trip)
        ),
        -- Split the GPS trace at every verified reading. Only the open interval
        -- accrues estimated miles. Closed intervals use the actual odometer delta.
        anchors AS (
          SELECT DISTINCT ON (at_time) at_time, reading
          FROM (
            SELECT trip_start AS at_time, starting_odometer AS reading, 0 AS precedence, 0 AS id
            FROM tracked_trip
            UNION ALL
            SELECT h.recorded_at AT TIME ZONE 'UTC', h.odometer_miles, 1, h.id
            FROM tracked_trip t JOIN vehicle_odometer_history h ON h.vehicle_id = v.id
            WHERE h.source = 'manual'
              AND (t.ending_odometer IS NOT NULL OR t.starting_odometer IS NULL OR h.odometer_miles >= t.starting_odometer)
              AND h.recorded_at >= (t.trip_start AT TIME ZONE 'UTC')
              AND h.recorded_at <= (t.until_at AT TIME ZONE 'UTC')
            UNION ALL
            SELECT until_at, ending_odometer, 2, 0 FROM tracked_trip WHERE ending_odometer IS NOT NULL
          ) readings
          WHERE reading IS NOT NULL
          ORDER BY at_time, precedence DESC, id DESC
        ),
        spans AS (
          SELECT at_time, reading, LEAD(at_time) OVER w AS next_at, LEAD(reading) OVER w AS next_reading
          FROM anchors WINDOW w AS (ORDER BY at_time)
        ),
        points AS (
          SELECT
            s.id,
            s.latitude::float AS lat,
            s.longitude::float AS lon,
            COALESCE(
              s.location_last_updated,
              s.vehicle_last_updated,
              s.captured_at
            ) AS seen_at
          FROM tracked_trip at
          JOIN vehicle_telemetry_snapshots s
            ON (
              (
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
            )
          WHERE s.latitude BETWEEN -90 AND 90
            AND s.longitude BETWEEN -180 AND 180
            AND COALESCE(
              s.location_last_updated,
              s.vehicle_last_updated,
              s.captured_at
            ) >= at.trip_start
            AND COALESCE(
              s.location_last_updated,
              s.vehicle_last_updated,
              s.captured_at
            ) <= at.until_at
        ),
        unique_points AS (
          SELECT DISTINCT ON (seen_at) lat, lon, seen_at
          FROM points
          ORDER BY seen_at, id DESC
        ),
        segments AS (
          SELECT
            lat,
            lon,
            seen_at, LAG(seen_at) OVER (ORDER BY seen_at) AS prev_at,
            LAG(lat) OVER (ORDER BY seen_at) AS prev_lat,
            LAG(lon) OVER (ORDER BY seen_at) AS prev_lon,
            EXTRACT(EPOCH FROM (seen_at - LAG(seen_at) OVER (ORDER BY seen_at))) AS elapsed_seconds
          FROM unique_points
        ), segment_miles AS (
          SELECT seen_at, prev_at, elapsed_seconds,
            2 * 3958.7613 * ASIN(
              SQRT(
                LEAST(
                  1,
                  POWER(SIN(RADIANS(lat - prev_lat) / 2), 2) +
                  COS(RADIANS(prev_lat)) *
                  COS(RADIANS(lat)) *
                  POWER(SIN(RADIANS(lon - prev_lon) / 2), 2)
                )
              )
            ) AS miles
          FROM segments
          WHERE prev_lat IS NOT NULL
            AND prev_lon IS NOT NULL
        ), measured AS (
          SELECT a.*,
            -- Prorate a segment that straddles a manual reading.
            COALESCE(SUM(g.miles * EXTRACT(EPOCH FROM (
              LEAST(g.seen_at, a.next_at) - GREATEST(g.prev_at, a.at_time)
            )) / NULLIF(g.elapsed_seconds, 0)), 0) AS gps_miles
          FROM spans a
          LEFT JOIN segment_miles g ON g.seen_at > a.at_time
            AND (a.next_at IS NULL OR g.prev_at < a.next_at)
            AND g.miles <= g.elapsed_seconds * (120.0 / 3600)
          GROUP BY a.at_time, a.reading, a.next_at, a.next_reading
        )
        SELECT
          CASE WHEN t.ending_odometer IS NULL THEN t.id END AS source_trip_id,
          t.reservation_id AS source_reservation_id,
          CASE WHEN t.ending_odometer IS NULL THEN t.trip_start END AS source_trip_start,
          CASE WHEN t.ending_odometer IS NULL THEN ROUND(m.reading + m.gps_miles)::integer END AS estimated_current_odometer,
          CASE WHEN t.ending_odometer IS NULL AND t.starting_odometer IS NOT NULL
            THEN ROUND(GREATEST(0, m.reading + m.gps_miles - t.starting_odometer)::numeric, 1)
          END AS estimated_trip_miles,
          (SELECT jsonb_agg(jsonb_build_object(
            'from', at_time, 'to', next_at, 'start', reading, 'end', next_reading,
            'gpsMiles', ROUND(gps_miles::numeric, 2),
            'adjustmentMiles', ROUND((next_reading - reading - gps_miles)::numeric, 2)
          ) ORDER BY at_time) FROM measured WHERE next_at IS NOT NULL OR t.ending_odometer IS NULL) AS gps_intervals
        FROM tracked_trip t JOIN measured m ON m.next_at IS NULL
      ) active_trip_odo ON TRUE
      LEFT JOIN LATERAL (
        SELECT *
        FROM (
          VALUES
            (
              -- An explicit reading supersedes older bookends, even for a downward correction.
              CASE WHEN (last_trip.ended_at IS NULL OR manual_reading.recorded_at >= last_trip.ended_at)
                AND (latest_maintenance.performed_at IS NULL OR manual_reading.recorded_at >= latest_maintenance.performed_at)
                AND active_trip_odo.source_trip_start IS NULL
                THEN manual_reading.odometer_miles::integer END,
              'manual',
              NULL::bigint,
              NULL::bigint,
              NULL::timestamptz,
              NULL::numeric,
              CASE WHEN manual_reading.is_correction THEN 'correction' ELSE 'manual' END,
              5
            ),
            (
              v.current_odometer_miles::integer,
              'vehicle',
              NULL::bigint,
              NULL::bigint,
              NULL::timestamptz,
              NULL::numeric,
              'source_of_truth',
              CASE WHEN last_trip.id IS NULL AND active_trip_odo.source_trip_id IS NULL THEN 1 ELSE 0 END
            ),
            (
              latest_maintenance.odometer_miles::integer,
              'maintenance',
              NULL::bigint,
              NULL::bigint,
              NULL::timestamptz,
              NULL::numeric,
              'manual',
              CASE WHEN active_trip_odo.source_trip_id IS NULL AND latest_maintenance.performed_at >= last_trip.ended_at
                AND latest_maintenance.odometer_miles >= last_trip.ending_odometer
                THEN 3 WHEN last_trip.id IS NULL AND active_trip_odo.source_trip_id IS NULL THEN 1 ELSE 0 END
            ),
            (
              last_trip.ending_odometer::integer,
              'trip_end',
              last_trip.id,
              last_trip.reservation_id,
              last_trip.trip_start,
              NULL::numeric,
              'recorded',
              2
            ),
            (
              active_trip_odo.estimated_current_odometer::integer,
              'active_trip_estimate',
              active_trip_odo.source_trip_id,
              active_trip_odo.source_reservation_id,
              active_trip_odo.source_trip_start,
              active_trip_odo.estimated_trip_miles,
              'derived',
              4
            )
        ) AS candidates(
          odometer_miles,
          source,
          source_trip_id,
          source_reservation_id,
          source_trip_start,
          estimated_trip_miles,
          confidence,
          priority
        )
        WHERE odometer_miles IS NOT NULL
        ORDER BY priority DESC, odometer_miles DESC
        LIMIT 1
      ) selected ON TRUE
      WHERE v.vin IS NOT NULL
        AND v.vin <> ''
        ${vehicleFilter}
    )
    INSERT INTO vehicle_odometer_rollups (
      vehicle_id,
      vehicle_vin,
      odometer_miles,
      source,
      source_trip_id,
      source_reservation_id,
      source_trip_start,
      estimated_trip_miles,
      confidence,
      metadata,
      calculated_at,
      updated_at
    )
    SELECT
      vehicle_id,
      vehicle_vin,
      odometer_miles,
      COALESCE(source, 'unknown'),
      source_trip_id,
      source_reservation_id,
      source_trip_start,
      estimated_trip_miles,
      COALESCE(confidence, 'unknown'),
      metadata,
      NOW(),
      NOW()
    FROM rollups
    ON CONFLICT (vehicle_id)
    DO UPDATE SET
      vehicle_vin = EXCLUDED.vehicle_vin,
      odometer_miles = EXCLUDED.odometer_miles,
      source = EXCLUDED.source,
      source_trip_id = EXCLUDED.source_trip_id,
      source_reservation_id = EXCLUDED.source_reservation_id,
      source_trip_start = EXCLUDED.source_trip_start,
      estimated_trip_miles = EXCLUDED.estimated_trip_miles,
      confidence = EXCLUDED.confidence,
      metadata = EXCLUDED.metadata,
      calculated_at = EXCLUDED.calculated_at,
      updated_at = NOW()
    WHERE vehicle_odometer_rollups.calculated_at <= EXCLUDED.calculated_at
    RETURNING vehicle_vin, odometer_miles, source, source_trip_id
    `,
    params
  );

  return {
    refreshed: rows.length,
    rows,
  };
}

async function refreshTripVehicleOdometer(client, tripId) {
  try {
    await require("../metrics/metricReportCache").invalidateMileageReports(client);
  } catch (error) {
    console.warn(`[odometer] mileage report refresh request failed for trip ${tripId}: ${error.message || error}`);
  }
  try {
    await refreshVehicleOdometerRollups({ client, tripId });
  } catch (error) {
    console.warn(`[odometer] refresh failed for trip ${tripId}: ${error.message || error}`);
  }
}

module.exports = {
  ensureVehicleOdometerRollupTable,
  refreshVehicleOdometerRollups,
  refreshTripVehicleOdometer,
};
