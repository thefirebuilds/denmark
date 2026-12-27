// SQL fragments below receive internal aliases and placeholders only.
function previousTripOdometerSql({ vehicle, before, exclude = "NULL" }) {
  const endedAt = "COALESCE(p.returned_at, LEAST(p.trip_end, p.completed_at))";
  return `
    SELECT p.id, p.reservation_id, p.trip_start, p.ending_odometer,
      ${endedAt} AS ended_at
    FROM trips p
    WHERE (${vehicle})
      AND p.id IS DISTINCT FROM ${exclude}
      AND p.deleted_at IS NULL
      AND p.canceled_at IS NULL
      AND LOWER(COALESCE(p.status, '')) NOT IN ('canceled', 'cancelled')
      AND LOWER(COALESCE(p.workflow_stage, '')) <> 'canceled'
      AND p.ending_odometer > 0
      AND (p.starting_odometer IS NULL OR p.ending_odometer >= p.starting_odometer)
      AND ${endedAt} <= ${before}
    ORDER BY ended_at DESC, p.id DESC
    LIMIT 1
  `;
}

module.exports = { previousTripOdometerSql };
