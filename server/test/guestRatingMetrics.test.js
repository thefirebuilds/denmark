const test = require('node:test');
const assert = require('node:assert/strict');
const { countGuestRatings, auditGuestRatings } = require('../services/metrics/metricHelpers');

test('ratings remain open only for eligible ended trips within the selected range and review window', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const trip = { trip_end: '2026-12-19T15:00:00Z', workflow_stage: 'complete' };
  const trips = [
    trip,
    { ...trip, guest_rating_received: true },
    { ...trip, trip_end: '2026-12-10T12:00:00Z' },
    { ...trip, trip_end: '2026-12-10T12:01:00Z' },
    { ...trip, trip_end: '2026-12-09T15:00:00Z', guest_rating_received: true },
    { ...trip, trip_end: '2026-12-20T13:00:00Z' },
    { ...trip, workflow_stage: 'booked' },
    { ...trip, trip_status: 'cancelled' },
    { ...trip, deleted_at: '2026-12-20T09:00:00Z' },
    { ...trip, trip_end: '2026-12-01T15:00:00Z', guest_rating_received: true },
  ];

  assert.deepEqual(
    countGuestRatings(trips, new Date('2026-12-05T00:00:00Z'), new Date('2026-12-20T23:59:59Z'), now),
    { received: 2, open: 2 }
  );
});

test('rating audit includes guest names and reservations for open and expired reviews', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const trip = { id: 1, reservation_id: '123', guest_name: 'Ashley', trip_end: '2026-12-19T15:00:00Z', workflow_stage: 'complete' };
  const audit = auditGuestRatings([
    trip,
    { ...trip, id: 2, reservation_id: '456', guest_name: 'Margaret', trip_end: '2026-12-09T15:00:00Z' },
    { ...trip, id: 3, guest_rating_received: true },
    { ...trip, id: 4, canceled_at: '2026-12-19T15:00:00Z' },
  ], null, now, now);
  assert.equal(audit.received, 1);
  assert.equal(audit.open, 1);
  assert.deepEqual(audit.outstanding.map(row => [row.guest_name, row.reservation_id, row.within_review_window]), [
    ['Margaret', '456', false], ['Ashley', '123', true],
  ]);
});
