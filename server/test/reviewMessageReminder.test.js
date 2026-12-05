const test = require('node:test');
const assert = require('node:assert/strict');
const { getReviewMessageReminders, acknowledgeReviewMessage, recordReviewRating } = require('../services/trips/reviewMessageReminder');
const { renderGuestMessage, saveGuestMessageTemplate } = require('../services/trips/guestMessageTemplates');

test('review reminders use the rating and review window gates and render tenant templates', async () => {
  const due = '2026-12-05T18:00:00.000Z';
  const [reminder] = await getReviewMessageReminders({ query: async sql => {
    assert.match(sql, /v\.turo_vehicle_id = t\.turo_vehicle_id/);
    assert.match(sql, /guest_rating_received IS NOT TRUE/);
    assert.match(sql, /trip_end <= NOW\(\) - INTERVAL '24 hours'/);
    assert.match(sql, /trip_end > NOW\(\) - INTERVAL '240 hours'/);
    assert.match(sql, /NOT \(COALESCE\(ack.value, '\{\}'::jsonb\) \? \('review-message:' \|\| t.id\)\)/);
    return { rows: [{
      trip_id: 5, guest_name: 'Jade Smith', vehicle_name: 'Hyundai Accent', vehicle_nickname: 'Winnie', due_at: due,
      templates: { review_follow_up: 'Thanks, {{guest_first_name}}! How was {{vehicle}}?' },
    }] };
  } });
  assert.equal(reminder.id, 'review-message:5');
  assert.equal(reminder.timestamp, due);
  assert.equal(reminder.review_message_draft, 'Thanks, Jade! How was Winnie?');
});

test('the default rating draft prefers a fleet nickname and uses an article for model names', () => {
  const trip = { guest_name: 'Yessica', vehicle_name: 'Hyundai Accent' };
  assert.match(renderGuestMessage('review_follow_up', { ...trip, vehicle_nickname: 'Delavan' }),
    /enjoyed your trip with Delavan\./);
  const fallback = renderGuestMessage('review_follow_up', trip);
  assert.match(fallback, /enjoyed your trip with the Hyundai Accent\./);
  assert.match(fallback, /Turo will remove our hosting account and take our vehicles off the platform/);
});

test('dismissing a review reminder persists by trip and guards against a changed end time', async () => {
  const tripEnd = '2026-12-04T18:00:00.000Z';
  await acknowledgeReviewMessage({ query: async (sql, args) => {
    assert.match(sql, /t.trip_end = \$5::timestamptz/);
    assert.equal(args[1], 'review-message:5');
    assert.equal(args[4], tripEnd);
    return { rowCount: 1 };
  } }, 5, tripEnd);
  await assert.rejects(acknowledgeReviewMessage({ query: async () => ({ rowCount: 0 }) }, 5, tripEnd), { statusCode: 409 });
});

test('marking sent records a resolution without setting a rating', async () => {
  await acknowledgeReviewMessage({ query: async (sql, args) => {
    assert.match(sql, /'resolution', \$6::text/);
    assert.equal(args[5], 'sent');
    assert.doesNotMatch(sql, /guest_rating_received/);
    return { rowCount: 1 };
  } }, 5, '2026-12-04T18:00:00.000Z', 'operator', true);
});

test('manually recording a rating preserves the first rating timestamp and validates the trip', async () => {
  const end = '2026-12-04T18:00:00.000Z';
  await recordReviewRating({ query: async (sql, args) => {
    assert.match(sql, /SET guest_rating_received = TRUE/);
    assert.match(sql, /COALESCE\(guest_rating_received_at, NOW\(\)\)/);
    assert.match(sql, /WHERE id = \$1 AND trip_end = \$2::timestamptz AND deleted_at IS NULL AND canceled_at IS NULL/);
    assert.deepEqual(args, [5, end]);
    return { rowCount: 1 };
  } }, 5, end);
  await assert.rejects(recordReviewRating({ query: async () => ({ rowCount: 0 }) }, 5, end), { statusCode: 409 });
});

test('template edits validate variables and save a single override', async () => {
  const text = 'Hi {{guest_first_name}}. Reservation {{reservation_id}}.';
  const db = { query: async (sql, args) => {
    assert.match(sql, /app_settings.value \|\| EXCLUDED.value/);
    assert.deepEqual(args, ['messages.guestTemplates', 'booking_airport', text]);
  } };
  await saveGuestMessageTemplate(db, 'booking_airport', text);
  await assert.rejects(saveGuestMessageTemplate(db, 'booking_airport', '{{unknown}}'), { statusCode: 400 });
  assert.equal(renderGuestMessage('booking_airport', { guest_name: 'Jade Smith', reservation_id: 123 }, { booking_airport: text }),
    'Hi Jade. Reservation 123.');
});
