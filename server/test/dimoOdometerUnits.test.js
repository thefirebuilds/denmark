const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(file, dependencies = {}) {
  const context = vm.createContext({ module: { exports: {} }, process, console,
    require: name => dependencies[name] || {},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), context);
  return context;
}

test('default DIMO input converts kilometers while a per-vehicle miles override preserves dashboard miles', () => {
  const { normalizeDimoSnapshot } = load('../services/dimo/collectDimoSnapshot.js').module.exports;
  const raw = { data: { signalsLatest: { powertrainTransmissionTravelledDistance: { value: 135000 }, speed: { value: 100 } } } };
  const standard = normalizeDimoSnapshot(raw, { vin: 'VIN', tokenId: 7 });
  const corrected = normalizeDimoSnapshot(raw, { vin: 'VIN', tokenId: 7, dimo_odometer_unit: 'mi' });
  assert.equal(Math.round(standard.odometer), 83885);
  assert.equal(corrected.odometer, 135000);
  assert.equal(corrected.speed, standard.speed);
  assert.equal(corrected.raw_payload.odometerInputUnit, 'mi');
  assert.equal(corrected.raw_payload.raw, raw);
});

test('fleet status keeps maintenance mileage authoritative while retaining the lower provider reading', async () => {
  const vehicle = { id: 1, vin: 'VIN', nickname: 'Toyota', current_odometer_miles: 135200 };
  const context = load('../services/vehicles/statusFeed.js', {
    '../../db': { query: async () => ({ rows: [vehicle] }) },
    '../bouncie/statusFeed': { getBouncieStatusFeed: async () => [] },
    '../dimo/statusFeed': { getDimoStatusFeed: async () => [{ vin: 'VIN', dimo_token_id: 7, telemetry: { odometer: 83885 } }] },
  });
  const result = await context.module.exports.getCombinedVehicleStatusFeed({ force: true });
  assert.equal(result[0].telemetry.odometer, 135200);
  assert.equal(result[0].telemetry.reported_odometer, 83885);
  assert.equal(result[0].current_odometer_miles, 135200);
  assert.equal(context.getDisplayOdometer(135200, 135300), 135300);
  assert.equal(context.getDisplayOdometer(null, null), null);
  assert.equal(context.getDisplayOdometer(0, null), 0);
});

test('DIMO history insertion rejects readings below the recorded mileage floor', async () => {
  const context = load('../services/dimo/collectDimoSnapshot.js');
  let query;
  await context.insertDimoOdometerHistory({ vin: 'VIN', odometer: 83885 }, { query: async (sql, values) => {
    query = sql;
    assert.equal(values[1], 83885);
    return { rowCount: 0 };
  } });
  assert.match(query, /\$2 >= COALESCE\(v.current_odometer_miles, 0\)/);
});

test('trip-anchored fleet mileage takes precedence over accumulated tracker drift', () => {
  const { mergeVehicleTelemetry } = load('../services/vehicles/statusFeed.js');
  const vehicle = { id: 1, vin: 'VIN', current_odometer_miles: 104200, trip_anchored_odometer: 99000 };
  const dimo = { vin: 'VIN', dimo_token_id: 7, telemetry: { odometer: 104500 } };
  const result = mergeVehicleTelemetry(vehicle, null, dimo);
  assert.equal(result.current_odometer_miles, 99000);
  assert.equal(result.telemetry.odometer, 99000);
  assert.equal(result.telemetry.reported_odometer, 104500);
});

test('previous return selects the latest eligible bookend for that vehicle, even after a downward correction', () => {
  const { DatabaseSync } = require('node:sqlite');
  const { previousTripOdometerSql } = require('../services/trips/odometerBookends');
  const db = new DatabaseSync(':memory:');
  try {
    db.function('least', (a, b) => a == null ? b : b == null ? a : Math.min(a, b));
    db.exec(`
      CREATE TABLE trips(id, reservation_id, trip_start, trip_end, returned_at, completed_at,
        ending_odometer, deleted_at, canceled_at, status, workflow_stage, turo_vehicle_id, starting_odometer);
      INSERT INTO trips VALUES
        (1, 1, 1, 2, NULL, NULL, 104000, NULL, NULL, 'complete', 'complete', 'car', NULL),
        (2, 2, 3, 8, 4, NULL, 99000, NULL, NULL, 'complete', 'complete', 'car', 98000),
        (3, 3, 4, 5, NULL, NULL, 110000, NULL, NULL, 'canceled', 'canceled', 'car', NULL),
        (4, 4, 4, 5, NULL, NULL, 120000, NULL, NULL, 'complete', 'complete', 'other', NULL),
        (5, 5, 6, 7, NULL, NULL, 130000, NULL, NULL, 'complete', 'complete', 'car', NULL),
        (6, 6, 4, 5, NULL, NULL, 97000, NULL, NULL, 'active', 'check_in', 'car', 99000);
    `);
    const prior = db.prepare(previousTripOdometerSql({
      vehicle: "p.turo_vehicle_id = ?", before: "?", exclude: "5",
    })).get('car', 6);
    assert.equal(prior.id, 2);
    assert.equal(prior.ending_odometer, 99000);
  } finally {
    db.close();
  }
});
