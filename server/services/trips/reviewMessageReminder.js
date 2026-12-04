const { TEMPLATE_KEY, renderGuestMessage } = require('./guestMessageTemplates');

const ACK_KEY = 'messages.reviewMessageAcknowledgements';
const reminderKey = tripId => `review-message:${tripId}`;

async function getReviewMessageReminders(db) {
  const { rows } = await db.query(`SELECT t.id AS trip_id, t.reservation_id, t.guest_name, t.vehicle_name,
      t.trip_start, t.trip_end, t.workflow_stage, t.pickup_location, t.return_location,
      t.trip_end + INTERVAL '24 hours' AS due_at, templates.value AS templates
    FROM trips t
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
    subject: `Request a trip rating for ${row.vehicle_name || 'vehicle'}`,
    timestamp: row.due_at, notification_created_at: row.due_at,
    trip_id: row.trip_id, reservation_id: row.reservation_id, guest_name: row.guest_name,
    vehicle_name: row.vehicle_name, trip_start: row.trip_start, trip_end: row.trip_end,
    trip_workflow_stage: row.workflow_stage,
    review_message_draft: renderGuestMessage('review_follow_up', row, row.templates),
  }));
}

async function acknowledgeReviewMessage(db, tripId, tripEnd, actor) {
  if (!Number.isSafeInteger(tripId) || tripId <= 0 || !tripEnd || !Number.isFinite(new Date(tripEnd).getTime())) {
    throw Object.assign(new Error('Valid trip ID and scheduled end time required'), { statusCode: 400 });
  }
  const { rowCount } = await db.query(`INSERT INTO app_settings (key, value, updated_at)
    SELECT $1, jsonb_build_object($2::text, jsonb_build_object('acknowledgedAt', NOW(), 'acknowledgedBy', $3::text)), NOW()
    FROM trips t WHERE t.id = $4 AND t.trip_end = $5::timestamptz
    ON CONFLICT (key) DO UPDATE SET value = app_settings.value || EXCLUDED.value, updated_at = NOW()`,
  [ACK_KEY, reminderKey(tripId), actor || 'dashboard', tripId, new Date(tripEnd).toISOString()]);
  if (!rowCount) throw Object.assign(new Error('Trip end time changed. Refresh the queue.'), { statusCode: 409 });
}

module.exports = { getReviewMessageReminders, acknowledgeReviewMessage };
