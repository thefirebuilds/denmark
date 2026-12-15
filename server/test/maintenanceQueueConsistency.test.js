const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('one automated battery inspection persists until recovery, even after it is manually resolved', async () => {
  const source = fs.readFileSync(require.resolve('../services/maintenance/getVehicleMaintenanceSummary'), 'utf8');
  const start = source.indexOf('async function ensureBatteryVoltageInspectionTask');
  const end = source.indexOf('function subtractDays', start);
  const activeStatuses = ['open', 'scheduled', 'in_progress', 'deferred'];
  const context = vm.createContext({ ACTIVE_TASK_STATUSES: activeStatuses, formatVoltage: String });
  vm.runInContext(source.slice(start, end), context);
  const inserted = [];
  let previous;
  const client = {
    async query(sql, args) {
      if (sql.includes('FROM maintenance_rules')) return { rows: [{ id: 8 }] };
      if (sql.includes('SELECT id, status')) return { rows: previous ? [previous] : [] };
      if (sql.includes('INSERT INTO maintenance_tasks')) {
        inserted.push(args[4]);
        previous = { id: inserted.length, status: 'open' };
        return { rows: [previous] };
      }
      if (sql.includes("jsonb_build_object(")) {
        previous.recovered_at = 'recovered';
        if (activeStatuses.includes(previous.status)) previous.status = 'resolved';
      }
      return { rows: [] };
    },
  };
  const reconcile = (health) => context.ensureBatteryVoltageInspectionTask(client, 'VIN', health);
  const low = { currentVoltage: 11.9, needsInspection: true, tone: 'fail', status: 'Low' };
  await reconcile(low);
  await reconcile({ ...low, currentRecordedAt: '2026-12-16T00:00:00Z' });
  previous.status = 'resolved';
  await reconcile(low);
  await reconcile({ currentVoltage: null, needsInspection: false });
  await reconcile(low);
  assert.deepEqual(inserted, ['battery_voltage_inspection:VIN:episode:first']);
  await reconcile({ currentVoltage: 12.8, needsInspection: false });
  await reconcile(low);
  assert.deepEqual(inserted, ['battery_voltage_inspection:VIN:episode:first', 'battery_voltage_inspection:VIN:episode:1']);
});

test('recurring Delavan checks remain in queue despite old passing history and absent mileage thresholds', async () => {
  const { buildQueueItemsFromSummary, buildInspectionHistoryMap } = await import('../../shared/maintenanceQueue.mjs');
  const codes = ['lights_check', 'fluid_leak_inspection', 'tire_pressure_check', 'cleaning'];
  const summary = {
    ruleStatuses: codes.map((ruleCode, i) => ({ ruleId: i + 1, ruleCode, title: ruleCode,
      status: 'due', nextDueMiles: null, nextDueDate: '2099-01-01',
      lastEvent: { result: 'pass', performedAt: '2026-09-01', odometerMiles: 90000 } })),
    ruleHistory: Object.fromEntries(codes.map(code => [code, [
      { result: 'pass', performedAt: '2026-09-01', odometerMiles: 90000 },
    ]])),
    tasks: [],
  };
  assert.equal(buildQueueItemsFromSummary(summary, buildInspectionHistoryMap(summary)).length, 4);
});

test('dispatch and maintenance share filtering for satisfied oil checks and duplicate tasks', async () => {
  const shared = await import('../../shared/maintenanceQueue.mjs');
  const frontend = await import('../../src/utils/maintUtils.js');
  assert.equal(shared.buildQueueItemsFromSummary, frontend.buildQueueItemsFromSummary);
  const summary = {
    ruleStatuses: [{ ruleId: 7, ruleCode: 'oil_level', title: 'Oil level', status: 'ok' }],
    tasks: [1, 2, 3, 4].map(id => ({ id, rule_id: 7, title: 'Check oil level', status: 'open',
      task_type: 'post_trip_oil_check', trigger_context: { ruleCode: 'oil_level' } })),
  };
  assert.equal(shared.buildQueueItemsFromSummary(summary).length, 0);
  const pending = { tasks: [1, 2, 3, 4].map(id => ({ id, title: 'Check oil level', status: 'open' })) };
  assert.equal(shared.buildQueueItemsFromSummary(pending).length, 1);
  assert.equal(shared.buildQueueItemsFromSummary({ tasks: [{ id: 9, title: 'Completed', status: 'completed' }] }).length, 0);
});
