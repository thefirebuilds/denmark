const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const { compareAvailability, getPublicFeedUrl } = require('../services/publicAvailabilityMonitor');

const belle = {
  nickname: 'Belle', turoVehicleId: '3382223',
  status: 'available_now', availableDates: ['2026-12-06', '2026-12-07'], unavailableDates: [],
};

test('detects the legacy Belle mismatch and changes to future booked days', () => {
  const bookedBelle = {
    ...belle, status: 'unavailable_until_current_trip_ends',
    availableDates: ['2026-12-07'], unavailableDates: ['2026-12-06'],
  };
  assert.deepEqual(compareAvailability([bookedBelle], [belle]), ['Belle']);
  assert.deepEqual(compareAvailability([bookedBelle], [bookedBelle]), []);
  assert.deepEqual(compareAvailability([belle], [{
    ...belle, availableDates: ['2026-12-06'], unavailableDates: ['2026-12-07'],
  }]), ['Belle']);
  assert.deepEqual(compareAvailability([belle], []), ['Belle']);
  assert.deepEqual(compareAvailability([], [belle]), ['Belle']);
});

test('ignores the rolling edge of the calendar while detecting a missing current day', () => {
  const published = { ...belle, availableDates: ['2026-12-05', '2026-12-06'] };
  assert.deepEqual(compareAvailability([belle], [published]), []);
  assert.deepEqual(compareAvailability([belle], [{ ...published, availableDates: ['2026-12-05'] }]), ['Belle']);
});

test('legacy ingest URL implies a public GET endpoint and an explicit read URL takes precedence', () => {
  const env = { PUBLIC_AVAILABILITY_INGEST_URL: 'https://example.test/api/vehicle-availability-ingest.php?key=ignored' };
  assert.equal(getPublicFeedUrl(env).href, 'https://example.test/api/availability.php');
  assert.equal(getPublicFeedUrl({ ...env, PUBLIC_AVAILABILITY_READ_URL: 'https://example.test/api/public/availability' }).pathname, '/api/public/availability');
  assert.equal(getPublicFeedUrl({ PUBLIC_AVAILABILITY_INGEST_URL: 'https://example.test/unknown-ingest' }), null);
});

test('records drift and clears it when the published snapshot matches after a push', async () => {
  const writes = [];
  let published = { updatedAt: '2026-12-06T15:40:00Z', vehicles: [] };
  const context = {
    module: { exports: {} }, URL, AbortSignal,
    process: { env: { PUBLIC_AVAILABILITY_READ_URL: 'https://example.test/api/availability.php' } },
    fetch: async () => ({ ok: true, json: async () => ({ payload: published }) }),
    require: name => name === '../db' ? { query: async (_sql, [, raw]) => {
      const value = JSON.parse(raw);
      writes.push(value);
      return { rows: [{ value }] };
    } } : { getPublicAvailability: async () => [belle] },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../services/publicAvailabilityMonitor'), 'utf8'), context);
  const { checkPublicAvailability } = context.module.exports;
  assert.equal((await checkPublicAvailability()).status, 'out_of_sync');
  assert.deepEqual(writes[0].vehicles, ['Belle']);
  assert.deepEqual(writes[0].differences, [{ vehicle: 'Belle', field: 'missing_from_website' }]);
  published = {
    ...published,
    vehicles: [{
      ...belle,
      status: 'available_until_next_booking',
      nextBookedDateTime: '2026-12-07T16:00:00Z',
      availableDates: ['2026-12-06'],
      unavailableDates: ['2026-12-07'],
    }],
  };
  await checkPublicAvailability();
  assert.deepEqual(writes[1].differences, [
    { vehicle: 'Belle', field: 'status', denmark: 'available_now', website: 'available_until_next_booking' },
    { vehicle: 'Belle', field: 'nextBookedDateTime', denmark: null, website: '2026-12-07T16:00:00Z' },
    { vehicle: 'Belle', field: 'date', date: '2026-12-07', denmark: true, website: false },
  ]);
  published = { ...published, vehicles: [belle] };
  assert.equal((await checkPublicAvailability({ afterPush: true })).status, 'in_sync');
  assert.equal(writes[2].firstDetectedAt, undefined);
});

test('scheduled checks repair status drift once before saving an alert', async () => {
  const writes = [];
  let published = { ...belle, status: 'available_until_next_booking' };
  const context = {
    module: { exports: {} }, URL, AbortSignal,
    process: { env: { PUBLIC_AVAILABILITY_READ_URL: 'https://example.test/feed' } },
    fetch: async () => ({ ok: true, json: async () => ({ vehicles: [published] }) }),
    require: name => name === '../db' ? { query: async (_sql, [, raw]) => {
      const value = JSON.parse(raw);
      writes.push(value.status);
      return { rows: [{ value }] };
    } } : { getPublicAvailability: async () => [belle] },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../services/publicAvailabilityMonitor'), 'utf8'), context);
  const { checkPublicAvailability } = context.module.exports;
  let pushes = 0;
  const repair = async () => { pushes++; published = belle; return { ok: true }; };
  await checkPublicAvailability({ repair });
  await checkPublicAvailability({ repair });
  assert.deepEqual(writes, ['in_sync', 'in_sync']);
  assert.equal(pushes, 1);
  published = { ...belle, status: 'unavailable' };
  await checkPublicAvailability({ repair: async () => { pushes++; return { ok: true }; } });
  assert.equal(pushes, 2);
  await checkPublicAvailability({ repair: async () => null });
  published = null;
  await checkPublicAvailability({ repair });
  assert.equal(pushes, 2);
  assert.deepEqual(writes.slice(2), ['out_of_sync', 'out_of_sync', 'unavailable']);
});
