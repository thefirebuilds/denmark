const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { getReimbursementPaymentStatus } = require('../services/reimbursementStatus');

test('Marleen automatic-charge emails confirm account credit regardless of no-response subject', () => {
  const body = `Marleen has been charged for your reimbursement invoice
Turo has credited your account for the invoice balance from Marleen’s trip with your Hyundai Veloster 2016.
Tolls\n$102.29\nTotal charge\n$102.29`;
  for (const subject of ['Marleen has been charged for your reimbursement invoice',
    'Marleen has not responded to your reimbursement invoice']) {
    assert.equal(getReimbursementPaymentStatus(subject, body), 'credited');
  }
  assert.equal(getReimbursementPaymentStatus('Marleen has been charged for your reimbursement invoice', ''), 'charged');
  assert.equal(getReimbursementPaymentStatus('Marleen has not responded to your reimbursement invoice', 'Please wait for payment.'), 'unconfirmed');
  assert.equal(getReimbursementPaymentStatus('Reimbursement invoice', 'Turo will credit your account after payment.'), 'unconfirmed');
  assert.equal(getReimbursementPaymentStatus('Reimbursement invoice', 'Turo has not credited your account.'), 'unconfirmed');
});

test('no-response duplicate suppression requires a charged sibling, matching trip and matching total', () => {
  const source = fs.readFileSync(path.join(__dirname, '../routes/messages.js'), 'utf8');
  const start = source.indexOf("LOWER(COALESCE(m.subject, '')) LIKE '%has not responded");
  const block = source.slice(start, start + 2300);
  assert.match(block, /has been charged for your reimbursement invoice/);
  assert.match(block, /substring\(COALESCE\(sibling.normalized_text_body/);
  assert.match(block, /= substring\(COALESCE\(m.normalized_text_body/);
  assert.match(block, /sibling.reservation_id = m.reservation_id/);
  assert.match(block, /INTERVAL '24 hours'/);
});
const path = require("node:path");
const { isDisputedReimbursement } = require("../services/reimbursementStatus");
const { summarizeTollInvoices, withTripTollInvoiceTotal, repairDuplicateTollInvoices } = require("../services/tollInvoiceTotals");

const albertoSent = {
  subject: "Reimbursement invoice",
  html_body: '<a href="https://turo.com/reservation/63778222/invoice-hub?invoiceId=120786705">View invoice</a>',
  normalized_text_body: "The reimbursement invoice has been sent to Alberto, who has until December 27 to pay or dispute the charges.\nTolls\n$96.94\nTotal charge\n$96.94",
  message_timestamp: "2026-12-25T20:31:00Z",
};
const albertoCredit = {
  ...albertoSent, subject: "Alberto has not responded to your reimbursement invoice",
  normalized_text_body: "Alberto has been charged for your reimbursement invoice\nTuro has credited your account for the invoice balance from Alberto’s trip.\nTolls\n$96.94\nTotal charge\n$96.94",
  message_timestamp: "2026-12-27T20:33:00Z",
};

test("reservation 63778222 counts invoice 120786705 once across sending, credit and replay", () => {
  const amount = rows => summarizeTollInvoices(rows).charged_toll_amount;
  assert.equal(amount([albertoSent]), 96.94);
  assert.equal(amount([albertoCredit, albertoSent]), 96.94);
  assert.equal(amount([albertoSent, albertoCredit, albertoCredit]), 96.94);
  const other = { ...albertoSent, html_body: albertoSent.html_body.replace('120786705', '120786706') };
  assert.equal(amount([albertoCredit, albertoSent, other]), 193.88);
  assert.equal(amount([albertoCredit, { ...other, html_body: null, text_body: 'https://turo.com/reservation/63778222/invoice-hub?invoiceId=3D120786706' }]), 193.88);
  assert.equal(amount([albertoCredit, { ...albertoSent, html_body: null }]), 96.94);
  assert.equal(amount([{ ...albertoCredit, html_body: null }, { ...albertoSent, html_body: null }]), 96.94);
  assert.equal(amount([{ ...albertoCredit, subject: 'Alberto has paid your reimbursement invoice', html_body: null,
    text_body: 'https://turo.com/reservation/63778222/invoice-hub%3FinvoiceId%3D120786705' }, albertoSent]), 96.94);
});

test("historical repair requires the old computed balance and preserves manual corrections", async () => {
  let balance = 193.88;
  let manual = false;
  const client = { query: async (sql, args) => {
    if (sql.includes('SELECT m.subject')) return { rows: [albertoCredit, albertoSent] };
    if (sql.includes('UPDATE trips')) {
      assert.match(sql, /NOT toll_charged_manually AND toll_charged_total = \$3/);
      assert.deepEqual(args, [15, 96.94, 193.88]);
      if (manual || balance !== args[2]) return { rowCount: 0 };
      balance = args[1];
      return { rowCount: 1, rows: [{ reservation_id: 63778222 }] };
    }
    return { rows: [] };
  }, release() {} };
  const pool = { connect: async () => client, query: async () => ({ rows: [{ id: 15 }] }) };
  assert.equal(await repairDuplicateTollInvoices(pool), 1);
  assert.equal(balance, 96.94);
  assert.equal(await repairDuplicateTollInvoices(pool), 0);
  balance = 193.88;
  manual = true;
  assert.equal(await repairDuplicateTollInvoices(pool), 0);
  assert.equal(balance, 193.88);
});

test("trip audit compares the cumulative tolls while retaining each invoice's own line items", () => {
  const source = fs.readFileSync(path.join(__dirname, "../routes/messages.js"), "utf8");
  const context = vm.createContext({ getReimbursementPaymentStatus });
  vm.runInContext(source.slice(source.indexOf("function toMoneyNumber("), source.indexOf("async function reconcileReadReimbursementInvoices(")), context);
  const summary = context.buildReimbursementInvoiceSummary({ ...albertoCredit, message_type: 'reimbursement_invoice',
    trip_record_toll_charged_total: '193.88', trip_record_toll_total: '193.88', invoice_trip_tolls: 193.88 });
  assert.equal(summary.total_charge, 96.94);
  assert.equal(summary.has_discrepancy, false);
  assert.equal(summary.payment_status, 'credited');
});

test("credit notices keep the original billing date and separate invoice snapshots", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../services/metrics/summaryService.js"), "utf8");
  const context = vm.createContext({ extractInvoiceId: require("../services/tollInvoiceTotals").extractInvoiceId });
  vm.runInContext(source.slice(source.indexOf("async function fetchLatestTollBillingSnapshots("), source.indexOf("function mapTollAuditCharge(")), context);
  const rows = [{ trip_id: 1, invoice_message_id: 4 }, { trip_id: 2, invoice_message_id: 5 },
    { trip_id: 1, invoice_message_id: 6 }, { trip_id: 2, invoice_message_id: 7 }];
  const messages = [albertoSent, albertoSent, albertoCredit, { ...albertoCredit, html_body: '?invoiceId=444' }]
    .map((message, i) => ({ ...message, invoice_message_id: i + 4 }));
  const result = await context.fetchLatestTollBillingSnapshots({ query: async () => ({ rows }) }, [1, 2], messages);
  assert.deepEqual(Array.from(result, row => row.invoice_message_id), [4, 7]);
  assert.equal(summarizeTollInvoices([albertoCredit, albertoSent]).charged_at, albertoSent.message_timestamp);
});

test("editing a billed toll total updates the charged amount that sync uses", () => {
  const { DatabaseSync } = require("node:sqlite");
  const { manualTollTotalUpdate } = require("../services/tollInvoiceTotals");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE trips(toll_total NUMERIC, toll_charged_total NUMERIC,
      toll_review_status TEXT, toll_charged_manually BOOLEAN);
      INSERT INTO trips VALUES (7.89, 7.89, 'billed', false), (7.89, NULL, 'pending', false);`);
    const update = db.prepare(`UPDATE trips SET
      ${manualTollTotalUpdate(":amount", "toll_review_status")}
      toll_total = :amount`);
    update.run({ amount: 7.89 });
    assert.equal(db.prepare("SELECT toll_charged_manually FROM trips WHERE rowid = 1").get().toll_charged_manually, 0);
    update.run({ amount: 11.51 });
    const trips = db.prepare("SELECT toll_charged_total, toll_charged_manually FROM trips ORDER BY rowid").all();
    assert.equal(trips[0].toll_charged_total, 11.51);
    assert.equal(trips[0].toll_charged_manually, 1);
    assert.equal(trips[1].toll_charged_total, null);
  } finally {
    db.close();
  }
});

test("separate toll invoices accumulate, including equal bills and paired automatic notices", async () => {
  const invoice = (subject, day, tolls = "2.24", total = tolls) => ({
    subject,
    normalized_text_body: `Tolls\n$${tolls}\nTotal charge - $${total}`,
    message_timestamp: `2026-12-${day}T12:00:00Z`,
  });
  const charged = "Guest has been charged for your reimbursement invoice";
  const rows = [
    invoice(charged, "11", "1.50", "11.50"),
    invoice("Guest has disputed your reimbursement invoice", "10", "30.00"),
    invoice(charged, "09"),
    invoice("Guest has not responded to your reimbursement invoice", "09"),
    invoice(charged, "08"),
  ];
  assert.deepEqual(summarizeTollInvoices(rows), {
    charged_toll_amount: 5.98,
    charged_at: rows[0].message_timestamp,
  });
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      return { rows };
    },
    release() { queries.push("release"); },
  };
  const pool = { connect: async () => client };
  for (let replay = 0; replay < 2; replay++) {
    await withTripTollInvoiceTotal(pool, 1, async (transaction, total) => {
      assert.equal(transaction, client);
      assert.equal(total, 5.98);
      assert.match(queries.at(-2), /FOR UPDATE/);
    });
    assert.deepEqual(queries.slice(-2), ["COMMIT", "release"]);
  }
});

test("dispute in subject or body is detected", () => {
  assert.equal(isDisputedReimbursement("Debra disputed your reimbursement invoice", "Refueling - $9.96"), true);
  assert.equal(isDisputedReimbursement("Reimbursement invoice", "Your guest is disputing the invoice"), true);
  assert.equal(isDisputedReimbursement("Reimbursement invoice", "Total charge $19.96"), false);
});

test("pending John Christian invoice is not disputed by instructional boilerplate", () => {
  assert.equal(isDisputedReimbursement("Reimbursement invoice", [
    "Your reimbursement invoice was sent to John Christian.",
    "Refueling - $8.64",
    "Refueling convenience fee - $10.00",
    "Total charge - $18.64",
    "Your guest can pay or dispute this invoice.",
    "If your guest has disputed the invoice, Turo will review it.",
  ].join("\n")), false);
});

test("optional, conditional and negated dispute language stays unconfirmed", () => {
  for (const text of [
    "Dispute invoice", "How to dispute your reimbursement invoice",
    "Your guest has not disputed the invoice.",
    "Your guest may dispute the invoice.",
    "Your guest has 48 hours to pay or dispute the invoice.",
    "If your guest is disputing the invoice, contact support.",
    "John has not disputed your reimbursement invoice",
  ]) {
    assert.equal(isDisputedReimbursement(text, text), false, text);
  }
});

test("explicit notifications still identify actual disputes", () => {
  assert.equal(isDisputedReimbursement("John Christian has disputed your reimbursement invoice", ""), true);
  assert.equal(isDisputedReimbursement("Reimbursement invoice", "Your guest, John Christian, has disputed the reimbursement invoice."), true);
  assert.equal(isDisputedReimbursement("Reimbursement invoice", "Your reimbursement invoice has been disputed."), true);
});

test("disputed invoice cannot update trip finances or closeout", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../services/saveMessage.js"), "utf8");
  const start = source.indexOf("async function applyTripCloseoutSignalsFromMessage(");
  const end = source.indexOf("function extractTripChangedFields", start);
  const context = { isDisputedReimbursement, pool: { query: () => assert.fail("must not write disputed charges") } };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  await context.applyTripCloseoutSignalsFromMessage({
    tripId: 1, messageType: "reimbursement_invoice",
    subject: "Debra disputed your reimbursement invoice",
    normalizedTextBody: "Refueling - $9.96\nRefueling convenience fee - $10.00\nTotal charge - $19.96",
  });
});
