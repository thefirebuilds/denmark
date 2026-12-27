const { isDisputedReimbursement, getReimbursementPaymentStatus } = require("./reimbursementStatus");

let reconciliationSchema;
function ensureTollReconciliationSchema(db) {
  if (!reconciliationSchema) {
    reconciliationSchema = db.query(`
      ALTER TABLE trips ADD COLUMN IF NOT EXISTS toll_charged_manually boolean NOT NULL DEFAULT false
    `).catch((error) => {
      reconciliationSchema = null;
      throw error;
    });
  }
  return reconciliationSchema;
}

function manualTollTotalUpdate(total, status) {
  const changed = `(${status}) = 'billed' AND (${total}) IS NOT NULL AND (
    (${total}) IS DISTINCT FROM toll_total OR toll_charged_total IS NULL
      OR toll_review_status IS DISTINCT FROM 'billed'
  )`;
  return `
    toll_charged_total = CASE WHEN ${changed} THEN ${total} ELSE toll_charged_total END,
    toll_charged_manually = CASE WHEN ${changed} THEN true ELSE toll_charged_manually END,
  `;
}

function amountInCents(body, label) {
  const match = String(body || "").match(new RegExp(`\\b${label}[\\s-]*\\$([0-9,]+(?:\\.\\d{2})?)`, "i"));
  return match ? Math.round(Number(match[1].replace(/,/g, "")) * 100) : null;
}

function extractTollAmountFromText(body) {
  const cents = amountInCents(body, "tolls?");
  return cents == null ? null : cents / 100;
}

function extractInvoiceId(message) {
  for (const field of ["html_body", "text_body", "normalized_text_body"]) {
    const text = String(message[field] || "").replace(/=\r?\n/g, "").replace(/=3D|%3D/gi, "=")
      .replace(/%3F/gi, "?").replace(/%26|&amp;|&#38;/gi, "&");
    const match = text.match(/[?&]invoiceId=(\d+)\b/i);
    if (match) return match[1];
  }
  return null;
}

function summarizeTollInvoices(messages, legacy = false) {
  const invoices = messages.flatMap((message) => {
    const body = message.normalized_text_body;
    const cents = amountInCents(body, "tolls?");
    if (cents == null || isDisputedReimbursement(message.subject, body)) return [];
    const date = message.message_timestamp || message.created_at || null;
    const subject = message.subject || "";
    const status = getReimbursementPaymentStatus(subject, body);
    const sent = /(?:reimbursement )?invoice (?:has been|was) sent to\b/i.test(String(body).replace(/\s+/g, " "));
    return [{ cents, date, total: amountInCents(body, "total charge"), subject,
      id: legacy ? null : extractInvoiceId(message), sent, confirmed: status === "credited" || status === "charged" }];
  });
  if (!invoices.length) return null;
  invoices.sort((a, b) => Date.parse(b.date || 0) - Date.parse(a.date || 0));

  // Turo can send both templates for the same automatic charge. Match each
  // charged notice at most once so separate equal-value bills can still count.
  const charged = invoices.filter(({ subject }) => /has been charged for your reimbursement invoice/i.test(subject));
  const paired = new Set();
  const distinct = [];
  for (const invoice of invoices) {
    if (/has not responded to your reimbursement invoice/i.test(invoice.subject) && invoice.total != null && invoice.date) {
      const sibling = charged.find((candidate) => candidate !== invoice &&
        (!invoice.id || !candidate.id || candidate.id === invoice.id) &&
        !paired.has(candidate) && candidate.total === invoice.total &&
        candidate.cents === invoice.cents && candidate.date &&
        Math.abs(new Date(candidate.date) - new Date(invoice.date)) <= 86400000
      );
      if (sibling) {
        paired.add(sibling);
        continue;
      }
    }
    distinct.push(invoice);
  }

  // Replays, reminders and payment notices share a single invoice balance.
  const seen = new Set();
  const unique = distinct.filter(invoice => {
    if (!invoice.id) return true;
    if (seen.has(invoice.id)) return false;
    seen.add(invoice.id);
    return true;
  });
  const matched = new Set();
  // A keyed bill with its own confirmation is already accounted for. Never
  // consume an unrelated, linkless bill for the same dollar amount as well.
  const sentIds = new Set(distinct.filter(row => row.sent && row.id).map(row => row.id));
  const confirmedIds = new Set(distinct.filter(row => row.confirmed && row.id).map(row => row.id));
  if (!legacy) {
    for (const confirmation of unique.filter(row => row.confirmed && row.date)) {
      if (sentIds.has(confirmation.id)) continue;
      const sent = unique.find(row => row.sent && !row.confirmed && !matched.has(row) &&
        !confirmedIds.has(row.id) &&
        (!row.id || !confirmation.id) && row.date && new Date(row.date) <= new Date(confirmation.date) &&
        new Date(confirmation.date) - new Date(row.date) <= 7 * 86400000 &&
        row.cents === confirmation.cents && row.total != null && row.total === confirmation.total);
      if (sent) matched.add(sent);
    }
  }
  const sum = unique.reduce((total, row) => total + (matched.has(row) ? 0 : row.cents), 0);

  const firstDates = new Map();
  for (const row of invoices) {
    if (row.id && row.date) firstDates.set(row.id, row.date);
  }
  const dates = unique.filter(row => !matched.has(row)).map(row => firstDates.get(row.id) || row.date).filter(Boolean);
  return {
    charged_toll_amount: sum / 100,
    charged_at: dates.sort((a, b) => new Date(b) - new Date(a))[0] ?? null,
  };
}

async function repairDuplicateTollInvoices(pool) {
  await ensureTollReconciliationSchema(pool);
  const { rows } = await pool.query(`
    SELECT t.id FROM trips t JOIN messages m ON m.trip_id = t.id
      OR (m.trip_id IS NULL AND m.reservation_id = t.reservation_id)
    WHERE t.deleted_at IS NULL AND t.canceled_at IS NULL AND t.toll_charged_total > 0
      AND NOT t.toll_charged_manually AND m.message_type = 'reimbursement_invoice'
      AND m.normalized_text_body ILIKE '%toll%'
    GROUP BY t.id HAVING COUNT(*) > 1 ORDER BY t.id
  `);
  let repaired = 0;
  for (const { id } of rows) {
    repaired += await withTripTollInvoiceTotal(pool, id, async (client, corrected, messages) => {
      const previous = summarizeTollInvoices(messages, true)?.charged_toll_amount;
      if (!(corrected > 0 && previous > corrected)) return 0;
      const result = await client.query(`
        UPDATE trips SET toll_charged_total = $2,
          toll_total = CASE WHEN toll_total = $3 THEN $2 ELSE toll_total END,
          updated_at = NOW()
        WHERE id = $1 AND NOT toll_charged_manually AND toll_charged_total = $3
          AND deleted_at IS NULL AND canceled_at IS NULL
        RETURNING reservation_id
      `, [id, corrected, previous]);
      if (result.rowCount) console.info(`[tolls] reservation ${result.rows[0].reservation_id}: duplicate invoice correction ${previous} -> ${corrected}`);
      return result.rowCount;
    });
  }
  return repaired;
}

async function withTripTollInvoiceTotal(pool, tripId, update) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Read invoices after obtaining the trip lock so a concurrent update
    // cannot overwrite a newer total with an earlier view of the messages.
    await client.query("SELECT id FROM trips WHERE id = $1 FOR UPDATE", [tripId]);
    const { rows } = await client.query(
      `SELECT m.subject, m.normalized_text_body, m.html_body, m.text_body, m.message_timestamp, m.created_at
       FROM trips t
       JOIN messages m ON m.trip_id = t.id
         OR (m.trip_id IS NULL AND m.reservation_id = t.reservation_id)
       WHERE t.id = $1 AND m.message_type = 'reimbursement_invoice'
       ORDER BY COALESCE(m.message_timestamp, m.created_at) DESC, m.id DESC`,
      [tripId]
    );
    const result = await update(client, summarizeTollInvoices(rows)?.charged_toll_amount ?? null, rows);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  ensureTollReconciliationSchema, manualTollTotalUpdate,
  extractInvoiceId, extractTollAmountFromText, summarizeTollInvoices, withTripTollInvoiceTotal, repairDuplicateTollInvoices,
};
