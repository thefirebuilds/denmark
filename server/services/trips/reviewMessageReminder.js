const { TEMPLATE_KEY, renderGuestMessage } = require('./guestMessageTemplates');

const ACK_KEY = 'messages.reviewMessageAcknowledgements';
const reminderKey = tripId => `review-message:${tripId}`;

async function getReviewMessageReminders(db) {
  const { rows } = await db.query(`SELECT t.id AS trip_id, t.reservation_id, t.guest_name, t.vehicle_name,
      v.nickname AS vehicle_nickname, t.trip_start, t.trip_end, t.workflow_stage, t.pickup_location, t.return_location,
      t.trip_end + INTERVAL '24 hours' AS due_at, templates.value AS templates
    FROM trips t
    LEFT JOIN LATERAL (
      SELECT v.nickname FROM vehicles v
      WHERE v.turo_vehicle_id = t.turo_vehicle_id
        OR (t.turo_vehicle_id IS NULL AND LOWER(TRIM(t.vehicle_name)) IN (
          LOWER(TRIM(v.nickname)), LOWER(TRIM(v.turo_vehicle_name))
        ))
      ORDER BY v.id LIMIT 1
    ) v ON true
    LEFT JOIN app_settings ack ON ack.key = $1
    LEFT JOIN app_settings templates ON templates.key = $2
    WHERE t.deleted_at IS NULL AND t.reservation_id IS NOT NULL
      AND COALESCE(t.status, '') NOT IN ('canceled', 'cancelled')
      AND COALESCE(t.workflow_stage, '') <> 'canceled'
      AND (t.returned_at IS NOT NULL OR t.closed_out = true
        OR t.workflow_stage IN ('in_progress', 'check_in', 'awaiting_expenses', 'complete'))
      AND t.guest_rating_received IS NOT TRUE
      AND t.trip_end <= NOW() - INTERVAL '24 hours'
      AND t.trip_end > NOW() - INTERVAL '240 hours'
      AND NOT (COALESCE(ack.value, '{}'::jsonb) ? ('review-message:' || t.id))
    ORDER BY t.trip_end, t.id`, [ACK_KEY, TEMPLATE_KEY]);

  return rows.map(row => ({
    id: reminderKey(row.trip_id), messageId: reminderKey(row.trip_id),
    type: 'review_message_required', status: 'read',
    subject: `Request a trip rating for ${row.vehicle_nickname || row.vehicle_name || 'vehicle'}`,
    timestamp: row.due_at, notification_created_at: row.due_at,
    trip_id: row.trip_id, reservation_id: row.reservation_id, guest_name: row.guest_name,
    vehicle_name: row.vehicle_name, vehicle_nickname: row.vehicle_nickname,
    trip_start: row.trip_start, trip_end: row.trip_end,
    trip_workflow_stage: row.workflow_stage,
    review_message_draft: renderGuestMessage('review_follow_up', row, row.templates),
  }));
}

function validateReviewTrip(tripId, tripEnd) {
  if (!Number.isSafeInteger(tripId) || tripId <= 0 || !tripEnd || !Number.isFinite(new Date(tripEnd).getTime())) {
    throw Object.assign(new Error('Valid trip ID and scheduled end time required'), { statusCode: 400 });
  }
  return new Date(tripEnd).toISOString();
}

async function acknowledgeReviewMessage(db, tripId, tripEnd, actor, sent = false) {
  const end = validateReviewTrip(tripId, tripEnd);
  const { rowCount } = await db.query(`INSERT INTO app_settings (key, value, updated_at)
    SELECT $1, jsonb_build_object($2::text, jsonb_build_object(
      'acknowledgedAt', NOW(), 'acknowledgedBy', $3::text, 'resolution', $6::text)), NOW()
    FROM trips t WHERE t.id = $4 AND t.trip_end = $5::timestamptz AND t.deleted_at IS NULL
    ON CONFLICT (key) DO UPDATE SET value = app_settings.value || EXCLUDED.value, updated_at = NOW()`,
  [ACK_KEY, reminderKey(tripId), actor || 'dashboard', tripId, end, sent ? 'sent' : 'dismissed']);
  if (!rowCount) throw Object.assign(new Error('Trip end time changed. Refresh the queue.'), { statusCode: 409 });
}

async function recordReviewRating(db, tripId, tripEnd) {
  const end = validateReviewTrip(tripId, tripEnd);
  const { rowCount } = await db.query(`UPDATE trips
    SET guest_rating_received = TRUE,
        guest_rating_received_at = COALESCE(guest_rating_received_at, NOW()),
        updated_at = CASE WHEN guest_rating_received IS NOT TRUE OR guest_rating_received_at IS NULL
          THEN NOW() ELSE updated_at END
    WHERE id = $1 AND trip_end = $2::timestamptz AND deleted_at IS NULL AND canceled_at IS NULL
      AND LOWER(COALESCE(status, '')) NOT IN ('canceled', 'cancelled')
      AND LOWER(COALESCE(workflow_stage, '')) NOT IN ('canceled', 'cancelled')`, [tripId, end]);
  if (!rowCount) throw Object.assign(new Error('This trip changed. Refresh the queue.'), { statusCode: 409 });
}

module.exports = { getReviewMessageReminders, acknowledgeReviewMessage, recordReviewRating };
