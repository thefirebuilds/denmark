#!/usr/bin/env node

require("dotenv").config({ path: require("node:path").join(__dirname, "../.env") });

const pool = require("../server/db");
const {
  applyTripCloseoutSignalsFromMessage,
  extractFuelReimbursementFromText,
} = require("../server/services/saveMessage");

async function main() {
  const { rows } = await pool.query(`
    SELECT t.id AS trip_id, m.subject, m.normalized_text_body
    FROM messages m
    JOIN trips t ON m.trip_id = t.id
      OR (m.trip_id IS NULL AND m.reservation_id = t.reservation_id)
    WHERE m.message_type = 'reimbursement_invoice'
      AND t.deleted_at IS NULL
    ORDER BY COALESCE(m.message_timestamp, m.created_at) ASC NULLS FIRST, m.id ASC
  `);

  let applied = 0;
  let withFuel = 0;

  for (const row of rows) {
    const fuel = extractFuelReimbursementFromText(row.normalized_text_body);
    if (fuel?.fuelTotal != null) {
      withFuel += 1;
    }

    await applyTripCloseoutSignalsFromMessage({
      tripId: row.trip_id,
      messageType: "reimbursement_invoice",
      subject: row.subject,
      normalizedTextBody: row.normalized_text_body,
    });
    applied += 1;
  }

  console.log(
    `[reimbursement:apply] applied ${applied} invoice message(s); ${withFuel} included fuel reimbursement`
  );
}

main()
  .catch((error) => {
    console.error(`[reimbursement:apply] failed: ${error.message || error}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => null);
  });
