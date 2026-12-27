const test = require('node:test');
const assert = require('node:assert/strict');

// Optional local PostgreSQL integration test. All tables live in an in-memory database.
let PGlite;
try {
  ({ PGlite } = require('@electric-sql/pglite'));
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

test('GPS estimates reconcile at manual readings and trip end without changing telemetry', {
  skip: PGlite ? false : 'Install @electric-sql/pglite to run the in-memory PostgreSQL test',
}, async (t) => {
  const { refreshVehicleOdometerRollups } = require('../services/vehicles/odometerRollupService');
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE vehicles(id bigint primary key,vin text unique,nickname text,turo_vehicle_id text,current_odometer_miles int,dimo_token_id int, external_vehicle_key text);
    CREATE TABLE trips(id bigint,reservation_id bigint,trip_start timestamptz,trip_end timestamptz,returned_at timestamptz,completed_at timestamptz,starting_odometer int,ending_odometer int,deleted_at timestamp,canceled_at timestamp,status text,workflow_stage text,turo_vehicle_id text,vehicle_name text);
    CREATE TABLE trip_intelligence(id bigint,trip_start timestamptz);
    CREATE TABLE maintenance_events(id bigint,vehicle_vin text,performed_at timestamp,odometer_miles int);
    CREATE TABLE vehicle_odometer_history(id bigint,vehicle_id bigint,source text,recorded_at timestamp,odometer_miles int,is_correction boolean);
    CREATE TABLE vehicle_telemetry_snapshots(id bigint,vin text,dimo_token_id int,external_vehicle_key text,latitude float,longitude float,location_last_updated timestamp,vehicle_last_updated timestamp,captured_at timestamp);
    INSERT INTO vehicles VALUES(1,'VIN','Menasha','123',190000);
    INSERT INTO trips VALUES(1,12,'2025-01-01','2025-01-02',null,null,144000,null,null,null,'active','in_progress','123');
    INSERT INTO vehicle_telemetry_snapshots(id,vin,latitude,longitude,captured_at) VALUES (1,'VIN',0,0,'2025-01-01'),(2,'VIN',1,0,'2025-01-01 01:00'),(3,'VIN',2,0,'2025-01-01 02:00');
  `);
  const client = { query: (sql, params) => params ? db.query(sql, params) : db.exec(sql) };
  async function check(expected, source) {
    await refreshVehicleOdometerRollups({ client, vehicleVin: 'VIN' });
    const { rows: [row] } = await db.query('SELECT * FROM vehicle_odometer_rollups');
    assert.equal(row.odometer_miles, expected);
    assert.equal(row.source, source);
    return row;
  }

  await db.exec("ALTER TABLE trips ADD COLUMN stage_updated_at timestamptz");
  await check(144138, 'active_trip_estimate');
  await db.exec("UPDATE trips SET workflow_stage='check_in', stage_updated_at='2025-01-01 01:15+00', ending_odometer=143000");
  await check(144069, 'active_trip_estimate');
  await db.exec("UPDATE trips SET workflow_stage='in_progress', ending_odometer=NULL");
  await db.exec(`INSERT INTO vehicle_odometer_history VALUES
    (1,1,'manual','2025-01-01 01:00',144106,true),
    (2,1,'dimo','2025-01-01 01:20',191000,false)`);
  const corrected = await check(144175, 'active_trip_estimate');
  assert.equal(Number(corrected.estimated_trip_miles), 175.1);
  assert.equal(corrected.metadata.gps_intervals[0].adjustmentMiles, 36.91);

  // A reading halfway between samples should count only half of that segment.
  await db.exec("INSERT INTO vehicle_odometer_history VALUES (3,1,'manual','2025-01-01 01:30',144110,true)");
  await check(144145, 'active_trip_estimate');
  await db.exec("UPDATE trips SET ending_odometer=144140, workflow_stage='awaiting_expenses'");
  const closed = await check(144140, 'trip_end');
  assert.equal(closed.metadata.gps_intervals.at(-1).adjustmentMiles, -4.55);
  await db.exec("INSERT INTO vehicle_odometer_history VALUES (4,1,'manual','2025-01-03',144106,true)");
  await check(144106, 'manual');
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM vehicle_telemetry_snapshots')).rows[0].n, 3);
});

