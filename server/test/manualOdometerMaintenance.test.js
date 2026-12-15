const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

// Exercise the rollup's candidate ordering with the same SQL expressions as production.
function mileage({ miles = 144106, ended = 10, service = 11, active = null, newer = null } = {}) {
  const source = fs.readFileSync(require.resolve('../services/vehicles/odometerRollupService'), 'utf8');
  const values = source.slice(source.indexOf('VALUES', source.indexOf(') active_trip_odo ON TRUE')),
    source.indexOf(') AS candidates(')).replace(/::\w+/g, '');
  const db = new DatabaseSync(':memory:');
  try {
    const query = 'WITH candidates AS (' + values.replace(
      /([a-z_]+)\.([a-z_]+)/g, (_, alias, field) => '$' + alias + '_' + field
    ) + ') SELECT column1 AS miles FROM candidates WHERE column1 IS NOT NULL ORDER BY column8 DESC, column1 DESC LIMIT 1';
    return db.prepare(query).get({
      manual_reading_recorded_at: 15, manual_reading_odometer_miles: miles, manual_reading_is_correction: 1,
      subsequent_reading_odometer_miles: newer, subsequent_reading_source: null,
      v_current_odometer_miles: miles, latest_maintenance_odometer_miles: 136439,
      latest_maintenance_performed_at: service, last_trip_id: 1, last_trip_ended_at: ended,
      last_trip_ending_odometer: 136000, last_trip_reservation_id: 2, last_trip_trip_start: 1,
      active_trip_odo_source_trip_id: active, active_trip_odo_source_trip_start: active,
      active_trip_odo_source_reservation_id: null, active_trip_odo_estimated_trip_miles: null,
      active_trip_odo_estimated_current_odometer: active ? 145000 : null,
    }).miles;
  } finally { db.close(); }
}

test('Menasha correction recalculates mileage status without changing service history', () => {
  const source = fs.readFileSync(require.resolve('../services/maintenance/getVehicleMaintenanceSummary'), 'utf8');
  const context = vm.createContext({ toIntOrNull: value => value ?? null });
  vm.runInContext(source.slice(source.indexOf('function getDefaultRuleStatus'), source.indexOf('function getCleaningStatus')), context);
  const rule = { last_event_id: 1, last_odometer_miles: 136439, interval_miles: 5000 };
  const status = currentOdometerMiles => context.getDefaultRuleStatus({ rule, currentOdometerMiles });
  assert.equal(status(136439).status, 'ok');
  assert.equal(mileage(), 144106);
  assert.equal(status(mileage()).status, 'overdue');
  assert.equal(status(mileage()).lastEvent.odometerMiles, 136439);
});

test('corrections can decrease mileage and yield to subsequent readings and trips', () => {
  assert.equal(mileage({ miles: 130000 }), 130000);
  assert.equal(mileage({ newer: 144200 }), 144200);
  assert.equal(mileage({ ended: 16 }), 136000);
  assert.equal(mileage({ service: 16 }), 136439);
  assert.equal(mileage({ active: 14 }), 144106);
  assert.equal(mileage({ active: 16 }), 145000);
});
