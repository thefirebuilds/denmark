const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const heading = "Guest has sent you a message about your Honda Fit";
const firstLine = "Hey, it’s me again.";
const secondLine = "Do you have a car tomorrow? My budget is $250–$380.";
const fullMessage = `${firstLine}\n${secondLine}`;
const html = `<h1>Guest has sent you a message</h1><p>${heading}.</p>
  <table><tr><td><img alt=""></td><td>${firstLine}<br>${secondLine}</td></tr></table>
  <a href="https://turo.com/us/en/reservation/123/messages">Reply</a>
  <h2>Trip</h2><p>Trip start: 10/15/25 9:30 AM</p><p>Reservation ID #123</p>`;

function loadParser(query = async () => ({ rows: [] })) {
  const module = { exports: {} };
  const parser = vm.createContext({
    module,
    console: { log() {} },
    require(name) {
      if (name === "luxon") return require(name);
      if (name === "../db") return { query };
      if (name === "./messageRuntimeSchema") return { ensureMessageRuntimeSchema: async () => {} };
      if (name === "./vehicles/extractTuroVehicle") return require("../services/vehicles/extractTuroVehicle");
      return {};
    },
  });
  vm.runInContext(fs.readFileSync(require.resolve("../services/saveMessage"), "utf8"), parser);
  return parser;
}

test("guest extraction keeps all lines and stops at the Reply CTA or trip details", () => {
  const parser = loadParser();
  for (const footer of ["Reply https://turo.com/us/en/reservation/123/messages", "Reply\nTrip", "Trip"]) {
    const text = `Guest has sent you a message\n${heading}.\n${fullMessage}\n${footer}\nTrip start: 10/15/25 9:30 AM`;
    const fields = parser.extractStructuredFieldsByType("guest_message", text, heading, "");
    assert.equal(fields.guestMessage, fullMessage);
  }
});

test("HTML-only and preview-only MIME text retain the full guest message", () => {
  const parser = loadParser();
  for (const text of [null, `${heading}.\n${firstLine}\nReply\nTrip`]) {
    const fields = parser.extractStructuredFieldsByType("guest_message", text, heading, html);
    assert.equal(fields.guestMessage, fullMessage);
  }
});

test("stored message repair updates only incomplete text that matches the saved first line", async () => {
  const updates = [];
  const parser = loadParser(async (sql, values) => {
    if (sql.includes("SELECT")) {
      return { rows: [
        { id: 1, guest_message: firstLine, html_body: html },
        { id: 2, guest_message: "Different existing text", html_body: html },
        { id: 3, guest_message: firstLine, normalized_text_body: `${heading}.\n${firstLine}\nReply\nTrip` },
      ] };
    }
    assert.match(sql, /UPDATE messages SET guest_message = \$2/);
    assert.match(sql, /guest_message IS NOT DISTINCT FROM \$3/);
    updates.push(Array.from(values));
    return { rowCount: 1 };
  });
  await parser.module.exports.backfillGuestMessageBodies();
  assert.deepEqual(updates, [[1, fullMessage, firstLine]]);
});
