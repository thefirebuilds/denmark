const test = require('node:test');
const assert = require('node:assert/strict');

test('inspection clock round-trips Central wall time and leaves legacy dates intact', async () => {
  const { centralInspectionTime, formatInspectionTime } = await import('../../src/utils/maintenanceHistory.js');
  const { normalizePerformedAt } = require('../services/maintenance/createMaintenanceEvent');
  for (const [wall, instant] of [
    ['2026-10-09T14:36', '2026-10-09T19:36:00.000Z'],
    ['2026-01-12T19:15', '2026-01-13T01:15:00.000Z'],
  ]) {
    assert.equal(normalizePerformedAt(wall), instant);
    assert.equal(centralInspectionTime(new Date(instant)), wall);
  }
  assert.throws(() => normalizePerformedAt('2026-03-08T02:15'), { statusCode: 400 });
  assert.equal(formatInspectionTime('2026-10-09T00:00:00.000Z'), 'Oct 9, 2026');
  assert.match(formatInspectionTime('2026-10-09T00:00:00.000Z', true), /Oct 8, 2026, 7:00 PM CDT/);
});

test('history retains two brake checks at different times and collapses duplicate rows', async () => {
  const { groupMaintenanceHistory, getUniqueMaintenanceHistory } = await import('../../src/utils/maintenanceHistory.js');
  const brake = { id: 1, type: 'brake_inspection', title: 'Brake Inspection', result: 'pass',
    odometerMiles: 127869, performedAt: '2026-04-17T00:00:00Z' };
  const entries = [brake, { ...brake, id: 2 }, { ...brake, id: 3, performedAt: '2026-04-17T17:00:00Z' }];
  assert.deepEqual(getUniqueMaintenanceHistory(entries).map(row => row.id), [3, 1]);
  assert.deepEqual(groupMaintenanceHistory({ serviceHistory: entries })[0].entries.map(row => row.service.id), [3, 1]);
});

test('logged oil changes appear in the rollup with or without a completed to-do', async () => {
  const { groupMaintenanceHistory } = await import('../../src/utils/maintenanceHistory.js');
  const service = { id: 1, type: 'oil_change', title: 'Oil and filter', groupTitle: 'Oil Change',
    performedAt: '2026-10-25T12:00:00Z', odometerMiles: 135000, result: 'performed' };
  const task = { id: 1, task_type: 'oil_change', title: 'Change oil', status: 'resolved', updated_at: '2026-09-10T12:00:00Z' };
  assert.equal(groupMaintenanceHistory({ serviceHistory: [service] })[0].title, 'Oil Change');
  const [group] = groupMaintenanceHistory({ serviceHistory: [service], taskHistory: [task] });
  assert.deepEqual(group.entries.map((entry) => entry.key), ['service:1', 'task:1']);
  assert.equal(group.entries[0].service.odometerMiles, 135000);
  assert.equal(group.entries[1].task, task);
});

test('maintenance history collapses duplicate notes and preserves distinct services and measurements', async () => {
  const { getUniqueMaintenanceHistory } = await import('../../src/utils/maintenanceHistory.js');
  const entry = { id: 1, performedAt: '2026-10-25T12:00:00Z', odometerMiles: 135000,
    notes: 'Oil changed', result: 'performed', data: { filter: true, oil: '5w30' } };
  const entries = [entry,
    { ...entry, id: 2, notes: '  OIL   changed ', data: { oil: '5w30', filter: true } },
    { ...entry, id: 3, performedAt: '2026-10-29T12:00:00Z' },
    { ...entry, id: 4, odometerMiles: 135100 },
    { ...entry, id: 5, data: { filter: false, oil: '5w30' } },
    { id: 6, performed_at: entry.performedAt, odometer_miles: 135000,
      notes: entry.notes, result: entry.result, data: entry.data },
  ];
  const unique = getUniqueMaintenanceHistory(entries);
  assert.equal(unique.length, 4);
  assert.equal(unique[0].id, 3);
  assert.equal(entries.length, 6);
  assert.equal(getUniqueMaintenanceHistory([]).length, 0);
});
