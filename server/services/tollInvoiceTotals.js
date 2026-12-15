const { isDisputedReimbursement } = require("./reimbursementStatus");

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

function summarizeTollInvoices(messages) {
  const invoices = messages.flatMap((message) => {
    const body = message.normalized_text_body;
    const cents = amountInCents(body, "tolls?");
    if (cents == null || isDisputedReimbursement(message.subject, body)) return [];
    const date = message.message_timestamp || message.created_at || null;
    return [{ cents, date, total: amountInCents(body, "total charge"), subject: message.subject || "" }];
  });
  if (!invoices.length) return null;

  // Turo can send both templates for the same automatic charge. Match each
  // charged notice at most once so separate equal-value bills can still count.
  const charged = invoices.filter(({ subject }) => /has been charged for your reimbursement invoice/i.test(subject));
  const paired = new Set();
  let sum = 0;
  for (const invoice of invoices) {
    if (/has not responded to your reimbursement invoice/i.test(invoice.subject) && invoice.total != null && invoice.date) {
      const sibling = charged.find((candidate) =>
        !paired.has(candidate) && candidate.total === invoice.total &&
        candidate.cents === invoice.cents && candidate.date &&
        Math.abs(new Date(candidate.date) - new Date(invoice.date)) <= 86400000
      );
      if (sibling) {
        paired.add(sibling);
        continue;
      }
    }
    sum += invoice.cents;
  }

  return {
    charged_toll_amount: sum / 100,
    charged_at: invoices.find(({ date }) => date)?.date ?? null,
  };
}

async function withTripTollInvoiceTotal(pool, tripId, update) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Read invoices after obtaining the trip lock so a concurrent update
    // cannot overwrite a newer total with an earlier view of the messages.
    await client.query("SELECT id FROM trips WHERE id = $1 FOR UPDATE", [tripId]);
    const { rows } = await client.query(
      `SELECT m.subject, m.normalized_text_body, m.message_timestamp, m.created_at
       FROM trips t
       JOIN messages m ON m.trip_id = t.id
         OR (m.trip_id IS NULL AND m.reservation_id = t.reservation_id)
       WHERE t.id = $1 AND m.message_type = 'reimbursement_invoice'
       ORDER BY COALESCE(m.message_timestamp, m.created_at) DESC, m.id DESC`,
      [tripId]
    );
    const result = await update(client, summarizeTollInvoices(rows)?.charged_toll_amount ?? null);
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
  extractTollAmountFromText, summarizeTollInvoices, withTripTollInvoiceTotal,
};
