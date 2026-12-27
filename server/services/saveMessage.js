// -----------------------------------------
// /server/services/saveMessage.js
// Service function to save an incoming message from the Turo inbox, 
// extract structured data from it, and persist it to the database
// -----------------------------------------

const pool = require("../db");
const { DateTime } = require("luxon");
const upsertTripFromMessage = require("./upsertTripFromMessage");
const { ensureMessageRuntimeSchema } = require("./messageRuntimeSchema");
const {
  captureTripTollBillingSnapshot,
} = require("./tolls/tollAuditService");


function clean(value) {
  if (value == null) return "";
  return String(value).trim();
}

function extractSecondaryDriverFields(
  normalizedTextBody,
  subject = "",
  htmlBody = ""
) {
  return baseExtractFields(normalizedTextBody, subject, htmlBody);
}

function extractReimbursementFields(
  normalizedTextBody,
  subject = "",
  htmlBody = ""
) {
  return baseExtractFields(normalizedTextBody, subject, htmlBody);
}

function isShortHostBooking(subject, text) {
  return /^.+(?:\u2019|')s trip is booked[!.]?$/i.test(subject) &&
    /\btrip with your .+? is booked from\b/i.test(text || "");
}

function isRenterSideTuroActivity({ subject = "", normalizedTextBody = "" } = {}) {
  const subjectText = clean(subject);
  const bodyText = String(normalizedTextBody || "");
  const combined = `${subjectText}\n${bodyText}`;

  // Host notices share booking summary headings with renter receipts.
  if (/\b(?:trip with your|about your)\b/i.test(subjectText) || isShortHostBooking(subjectText, bodyText)) {
    return false;
  }

  const renterSideSignals = [
    /^.+ has sent you a message about their .+$/i,
    /^.+ has sent you a message about .+['’]s .+$/i,
    /^you[’']re booked!?/i,
    /\byour trip with\b/i,
    /\bfrom your trip with\b/i,
    /\bupcoming charges from your trip with\b/i,
    /\babout their\b/i,
    /\babout your host\b/i,
    /\btotal paid\b/i,
    /\bview receipt\b/i,
    /\bowned by:\b/i,
  ];

  return renterSideSignals.some((pattern) => pattern.test(combined));
}

function classifyMessageType(subject, normalizedTextBody = "") {
  const s = clean(subject);

  if (!s) return "turo_notification";

  if (isRenterSideTuroActivity({ subject: s, normalizedTextBody })) {
    return "renter_activity";
  }

  if (/^.+ has sent you a message about your .+$/i.test(s)) {
    return "guest_message";
  }

  if (/^.+ has added another driver to their trip with your .+$/i.test(s)) {
    return "secondary_driver_added";
  }

  if (/^.+ has cancell?ed their trip(?: with your .+)?[.!]?$/i.test(s)) {
    return "trip_canceled";
  }

  if (/^turo has cancell?ed .+ trip with your .+$/i.test(s)) {
    return "trip_canceled";
  }

  if (/^.+(?:'|\u2019|`)s trip with your .+ was canceled$/i.test(s)) {
    return "trip_canceled";
  }

  if (/^.+(?:'|\u2019|`)s trip with your .+ was cancelled$/i.test(s)) {
    return "trip_canceled";
  }

  if (/^.+['â€™]s trip with your .+ was canceled$/i.test(s)) {
    return "trip_canceled";
  }

  if (/^.+['â€™]s trip with your .+ was cancelled$/i.test(s)) {
    return "trip_canceled";
  }

  if (/^.+ has changed their trip with your .+ \(\d+\)$/i.test(s)) {
    return "trip_changed";
  }

  if (/^.+ has requested a change to their trip with your .+$/i.test(s)) {
    return "trip_changed";
  }

  if (/^you[’']ve confirmed .+ change request with your .+$/i.test(s)) {
    return "trip_changed";
  }

  if (/^.+(?:\u2019|')s trip with your .+ is booked!?$/i.test(s) ||
      isShortHostBooking(s, normalizedTextBody)) {
    return "trip_booked";
  }

  if (/^.+ has just rated their trip$/i.test(s)) {
    return "trip_rated";
  }

  if (
    /^reimbursement invoice$/i.test(s) ||
    /^.+ has (?:paid|accepted) (?:your|the) reimbursement invoice[.!]?$/i.test(s) ||
    /^.+ disputed your reimbursement invoice$/i.test(s) ||
    /^.+ has been charged for your reimbursement invoice$/i.test(s) ||
    /^.+ has not responded to your reimbursement invoice$/i.test(s)
  ) {
    return "reimbursement_invoice";
  }

  if (/^your earnings are on the way!?$/i.test(s)) {
    return "payment_notice";
  }

  return "turo_notification";
}

function normalizeTextBodyForAnalysis(value) {
  if (value == null) return null;

  let text = String(value);

  text = text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u00A0/g, " ")
    .replace(/\u202F/g, " ")
    .replace(/\u2007/g, " ")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const junkPatterns = [
    /^download the turo app$/i,
    /^available on ios and android$/i,
    /^have a question\?$/i,
    /^visit the turo help center/i,
    /^turo inc\./i,
    /^notice: do not respond to requests to schedule or pay for transactions outside of turo\./i,
  ];

  const cleanedLines = lines.filter((line) => {
    return !junkPatterns.some((re) => re.test(line));
  });

  return cleanedLines.join("\n") || null;
}

function normalizeNewlines(value) {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function normalizeUnicodeSpaces(value) {
  return value
    .replace(/\u00A0/g, " ")
    .replace(/\u202F/g, " ")
    .replace(/\u2007/g, " ")
    .replace(/[\u200B-\u200D\uFEFF]/g, "");
}

function cleanTextBody(value) {
  if (value == null) return null;

  let text = String(value);
  text = normalizeNewlines(text);
  text = normalizeUnicodeSpaces(text);
  text = text.replace(/[ \t]+$/gm, "");
  text = text.replace(/\n{4,}/g, "\n\n\n");
  text = text.replace(/[ \t]{2,}/g, " ");
  text = text.trim();

  return text || null;
}

function cleanHtmlBody(value) {
  if (value == null) return null;

  let html = String(value);
  html = normalizeNewlines(html);
  html = normalizeUnicodeSpaces(html);
  html = html.trim();

  return html || null;
}

function cleanHeaders(value) {
  if (value == null) return null;

  let text = String(value);
  text = normalizeNewlines(text);
  text = normalizeUnicodeSpaces(text);
  text = text.replace(/[ \t]+$/gm, "").trim();

  return text || null;
}

function stripHtml(html) {
  if (!html) return "";
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtmlEntities(value) {
  return String(value || "")
    .replace(/&#(\d+);/g, (_match, decimal) =>
      String.fromCodePoint(Number.parseInt(decimal, 10))
    )
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&nbsp;|&#8239;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function htmlToStructuredText(html) {
  if (!html) return "";
  return decodeHtmlEntities(
    String(html)
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:address|div|h[1-6]|li|p|table|td|th|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function extractAmount({ subject, textBody, htmlBody, rawHeaders }) {
  const haystack = [
    subject || "",
    textBody || "",
    stripHtml(htmlBody || ""),
    rawHeaders || "",
  ].join("\n");

  const patterns = [
    /you earn:\s*\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/i,
    /earnings?:\s*\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/i,
    /trip total:\s*\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})?)/i,
    /\$([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2}))/,
  ];

  for (const pattern of patterns) {
    const match = haystack.match(pattern);
    if (match) {
      const normalized = match[1].replace(/,/g, "");
      const amount = Number(normalized);
      if (!Number.isNaN(amount)) return amount;
    }
  }

  return null;
}

function extractMatch(text, regex, group = 1) {
  const match = String(text || "").match(regex);
  return match ? (match[group] || "").trim() || null : null;
}

function parseInteger(value) {
  if (!value) return null;
  const n = Number(String(value).replace(/,/g, ""));
  return Number.isNaN(n) ? null : n;
}

function parseTuroDateTime(value) {
  if (!value) return null;

  const raw = String(value)
    .replace(/[–—-]+$/g, "")
    .trim();
  if (!raw) return null;

  const formats = [
    "M/d/yyyy h:mm a",
    "M/d/yy h:mm a",
    "cccc, LLLL d, yyyy, h:mm a",
    "cccc, LLL d, yyyy, h:mm a",
    "LLLL d, yyyy, h:mm a",
    "LLL d, yyyy, h:mm a",
  ];

  for (const format of formats) {
    const dt = DateTime.fromFormat(raw, format, {
      zone: "America/Chicago",
    });

    if (dt.isValid) {
      return dt.toUTC().toISO();
    }
  }

  return null;
}

function extractVehicleListingUrlFromHtml(html) {
  return require('./vehicles/extractTuroVehicle').extractTuroVehicle(html);
}

function extractVehicleImageUrlFromHtml(html) {
  if (!html) return null;

  const match = String(html).match(
    /<img\b(?=[^>]*\bclass=(["'])[^"']*\bvehicle-image\b[^"']*\1)[^>]*\bsrc=(["'])(https?:\/\/[^"']+)\2/i
  );

  return match ? match[3] : null;
}

const LOCATION_LABELS = new Set([
  "location",
  "delivery",
  "pickup",
  "pickup location",
  "launch",
  "launch location",
  "pickup & return",
  "pickup and return",
  "pickup & return location",
  "pickup and return location",
  "return",
  "return location",
  "dropoff",
  "drop-off",
  "drop off",
]);

const LOCATION_STOP_LABELS = new Set([
  "reply",
  "trip",
  "booked trip",
  "trip start",
  "trip end",
  "reservation id",
  "total paid",
  "you earn",
  "total distance included",
  "mileage included",
  "view trip details",
  "view receipt",
  "about your host",
  "about your guest",
  "about the host",
  "about the guest",
  "download the turo app",
  "have a question?",
]);

function cleanLocationLine(value) {
  const text = String(value || "")
    .replace(/\[([^\]]+)\]\([^\n]*?\)/g, "$1")
    .replace(/\s*[\[(]https?:\/\/[^\])]+[\])]/gi, "")
    .replace(/\*\*/g, "")
    .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*,?\s*Guests see\s*:\s*.*$/i, "")
    .trim();
  if (!text) return null;
  if (/^[|:\s-]+$/.test(text) || /^\[?image\]?/i.test(text)) return null;
  if (/^<?https?:\/\//i.test(text) || /^unknown$/i.test(text)) return null;
  if (/^view\b/i.test(text)) return null;
  return text;
}

function extractLocationBlock(lines, startIndex) {
  const parts = [];

  for (let i = startIndex + 1; i < lines.length && parts.length < 3; i += 1) {
    const line = cleanLocationLine(lines[i]);
    if (!line) continue;

    const normalized = line.replace(/:$/, "").toLowerCase();
    if (LOCATION_STOP_LABELS.has(normalized) || LOCATION_LABELS.has(normalized)) {
      break;
    }
    if (/^(trip start|trip end|reservation id|total paid|you earn)\b/i.test(line)) {
      break;
    }
    if (/^Guests see\s*:/i.test(line)) break;

    parts.push(line);
  }

  return parts.length ? parts.join(", ") : null;
}

function extractTripLocations(lines) {
  lines = lines.flatMap((line) => String(line).split(/<br\s*\/?>/i))
    .map(cleanLocationLine).filter(Boolean);
  let pickupLocation = null;
  let returnLocation = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const normalized = line.replace(/:$/, "").toLowerCase();
    const inline = line.match(
      /^(Location|Pickup\s*(?:&|and)\s*return(?: location)?|Delivery|Launch(?: location)?|Pickup(?: location)?|Return(?: location)?|Drop[- ]?off)\s*:\s*(.+)$/i
    );

    if (inline) {
      const label = inline[1].toLowerCase();
      const value = cleanLocationLine(inline[2]);
      if (!value) continue;
      if (label === "location" || /^pickup\s*(?:&|and)\s*return/.test(label)) {
        pickupLocation = pickupLocation || value;
        returnLocation = returnLocation || value;
      } else if (label === "delivery" || label.startsWith("pickup") || label.startsWith("launch")) {
        pickupLocation = pickupLocation || value;
      } else {
        returnLocation = returnLocation || value;
      }
      continue;
    }

    if (!LOCATION_LABELS.has(normalized)) continue;

    const value = extractLocationBlock(lines, i);
    if (!value) continue;

    if (normalized === "location" || /^pickup\s*(?:&|and)\s*return/.test(normalized)) {
      pickupLocation = pickupLocation || value;
      returnLocation = returnLocation || value;
    } else if (normalized === "delivery" || normalized.startsWith("pickup") || normalized.startsWith("launch")) {
      pickupLocation = pickupLocation || value;
    } else {
      returnLocation = returnLocation || value;
    }
  }

  return {
    pickupLocation,
    returnLocation: returnLocation || pickupLocation,
  };
}

function baseExtractFields(normalizedTextBody, subject = "", htmlBody = "") {
  const text = normalizedTextBody || "";
  const lines = text.split("\n").map((s) => s.trim()).filter(Boolean);
  const textLocations = extractTripLocations(lines);
  const htmlLocations = extractTripLocations(
    htmlToStructuredText(htmlBody)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
  );
  const locations = {
    pickupLocation:
      textLocations.pickupLocation || htmlLocations.pickupLocation || null,
    returnLocation:
      textLocations.returnLocation || htmlLocations.returnLocation || null,
  };
  locations.returnLocation = locations.returnLocation || locations.pickupLocation;

  const reservationId =
    extractMatch(text, /Reservation ID\s*#\s*(\d+)/i) ||
    extractMatch(text, /https?:\/\/turo\.com\/reservation\/(\d+)(?:\/[^\s)]*)?/i) ||
    extractMatch(htmlBody, /https?:\/\/turo\.com\/(?:us\/en\/)?reservation\/(\d+)(?:\/[^"]*)?/i);

  const tripStartRaw = extractMatch(text, /Trip start:\s*(.+)/i);
  const tripEndRaw = extractMatch(text, /Trip end:\s*(.+)/i);
  const mileageIncluded = extractMatch(
    text,
    /Mileage included:\s*([\d,]+)\s*miles/i
  );
  const guestProfileUrl = extractMatch(
    text,
    /View .+? profile:\s*(https?:\/\/\S+)/i
  );

  const replyUrl =
    extractMatch(text, /^Reply\s+(https?:\/\/\S+)/im) ||
    extractMatch(
      htmlBody,
      /href="(https?:\/\/turo\.com\/(?:us\/en\/)?reservation\/\d+\/messages)"/i
    );

  const tripDetailsUrl =
    extractMatch(text, /Send .+? a message:\s*(https?:\/\/\S+)/i) ||
    extractMatch(text, /View trip details at\s+(https?:\/\/\S+)/i) ||
    extractMatch(text, /View Invoice\s+\((https?:\/\/\S+)\)/i) ||
    extractMatch(text, /View receipt\s+\((https?:\/\/\S+)\)/i) ||
    extractMatch(
      htmlBody,
      /href="(https?:\/\/turo\.com\/(?:us\/en\/)?reservation\/\d+(?:\/[^"]*)?)"/i
    );

  const vehicleListing = extractVehicleListingUrlFromHtml(htmlBody);
  const vehicleImageUrl = extractVehicleImageUrlFromHtml(htmlBody);

  const phone =
    extractMatch(text, /(?:^|\n)(\(\d{3}\)\s*\d{3}-\d{4})(?:\n|$)/m) ||
    extractMatch(text, /(?:^|\n)(\d{3}[-. ]\d{3}[-. ]\d{4})(?:\n|$)/m);

  let vehicleName = null;
  let vehicleYear = null;

  for (const line of lines) {
    const m = line.match(/^(.+?)\s+(\d{4})$/);
    if (!m) continue;

    const candidateName = m[1].trim();
    const candidateYear = Number(m[2]);

    if (
      !/^Trip start:/i.test(line) &&
      !/^Trip end:/i.test(line) &&
      !/^Reservation ID/i.test(line) &&
      candidateYear >= 1990 &&
      candidateYear <= 2100
    ) {
      vehicleName = candidateName;
      vehicleYear = candidateYear;
      break;
    }
  }

  const guestName =
    extractMatch(text, /booked by\s+(.+)/i) ||
    extractMatch(text, /requested by\s+(.+)/i) ||
    extractMatch(text, /Your guest,\s+(.+?),\s+has accepted the reimbursement invoice\./i) ||
    extractMatch(text, /The reimbursement invoice has been sent to\s+(.+?),\s+who has until/i) ||
    extractMatch(subject, /^(.+?) has sent you a message about your /i) ||
    extractMatch(subject, /^(.+?) has added another driver to their trip with your /i) ||
    extractMatch(subject, /^(.+?) has changed their trip with your /i) ||
    extractMatch(subject, /^(.+?) has cancell?ed their trip(?: with your .+)?[.!]?$/i) ||
    extractMatch(subject, /^(.+?)[’']s trip (?:with your |is booked\b)/i) ||
    extractMatch(subject, /^(.+?) has just rated their trip/i) ||
    extractMatch(subject, /^(.+?) has (?:paid|accepted) (?:your|the) reimbursement invoice/i) ||
    extractMatch(subject, /^(.+?) has been charged for your reimbursement invoice/i) ||
    extractMatch(subject, /^(.+?) has not responded to your reimbursement invoice/i);

  return {
    guestName: guestName || null,
    guestPhone: phone || null,
    guestProfileUrl: guestProfileUrl || null,
    vehicleName: vehicleName || null,
    vehicleYear: vehicleYear || null,
    vehicleListingUrl: vehicleListing.url || null,
    vehicleListingId: vehicleListing.id || null,
    vehicleImageUrl: vehicleImageUrl || null,
    reservationId: reservationId ? Number(reservationId) : null,
    tripStart: parseTuroDateTime(tripStartRaw),
    tripEnd: parseTuroDateTime(tripEndRaw),
    pickupLocation: locations.pickupLocation,
    returnLocation: locations.returnLocation,
    mileageIncluded: parseInteger(mileageIncluded),
    guestMessage: null,
    replyUrl: replyUrl || null,
    tripDetailsUrl: tripDetailsUrl || null,
  };
}

function extractGuestMessageBody(text) {
  const lines = (text || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  const heading = lines.findIndex(line => /^.+ has sent you a message about your .+$/i.test(line));
  if (heading < 0) return null;

  const footer = /^(?:Trip\s*:?$|Trip (?:start|end):|Reservation ID\s*#|booked by\b|View trip details\b|Download the Turo app$|NOTICE: Do not respond)/i;
  const end = lines.findIndex((line, index) => index > heading && (
    footer.test(line) ||
    /^Reply\s*:?\s+(?:<?https?:\/\/|\[https?:\/\/)/i.test(line) ||
    (/^Reply$/i.test(line) && (!lines[index + 1] || footer.test(lines[index + 1]) ||
      /^https?:\/\/(?:www\.)?turo\.com\//i.test(lines[index + 1])))
  ));
  return lines.slice(heading + 1, end < 0 ? undefined : end).join("\n") || null;
}

function getGuestMessage(normalizedTextBody, htmlBody) {
  const text = extractGuestMessageBody(normalizedTextBody);
  const html = extractGuestMessageBody(htmlToStructuredText(htmlBody));
  return !text || html?.startsWith(`${text}\n`) ? html : text;
}

function extractGuestMessageFields(normalizedTextBody, subject = "", htmlBody = "") {
  return {
    ...baseExtractFields(normalizedTextBody, subject, htmlBody),
    guestMessage: getGuestMessage(normalizedTextBody, htmlBody),
  };
}

function parseMoney(value) {
  if (!value) return null;
  const n = Number(String(value).replace(/,/g, ""));
  return Number.isNaN(n) ? null : n;
}

function roundMoney(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function extractInvoiceAmount(text, label) {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`(?:^|\\n)\\s*${escapedLabel}\\s*-\\s*\\$([0-9,]+(?:\\.\\d{2})?)`, "i"),
    new RegExp(`(?:^|\\n)\\s*${escapedLabel}\\s*\\n\\s*\\$([0-9,]+(?:\\.\\d{2})?)`, "i"),
  ];

  for (const pattern of patterns) {
    const match = String(text || "").match(pattern);
    const amount = parseMoney(match?.[1]);
    if (amount != null) return roundMoney(amount);
  }

  return null;
}

const { ensureTollReconciliationSchema, extractTollAmountFromText, withTripTollInvoiceTotal } = require("./tollInvoiceTotals");

function extractFuelReimbursementFromText(normalizedTextBody) {
  const text = String(normalizedTextBody || "");
  const refueling =
    extractInvoiceAmount(text, "Refueling") ?? extractInvoiceAmount(text, "Refuel");
  const refuelingFee =
    extractInvoiceAmount(text, "Refueling convenience fee") ??
    extractInvoiceAmount(text, "Fee");

  if (refueling == null && refuelingFee == null) {
    return null;
  }

  return {
    refueling,
    refuelingFee,
    fuelTotal: roundMoney((refueling || 0) + (refuelingFee || 0)),
  };
}

const { isDisputedReimbursement } = require("./reimbursementStatus");

async function applyTripCloseoutSignalsFromMessage({
  tripId,
  messageType,
  subject = "",
  normalizedTextBody,
  invoiceMessageId = null,
  invoiceTimestamp = null,
}) {
  if (!tripId) {
    return;
  }

  if (messageType !== "reimbursement_invoice") {
    return;
  }

  if (isDisputedReimbursement(subject, normalizedTextBody)) return;

  const tollAmount = extractTollAmountFromText(normalizedTextBody);
  const tollInvoice = tollAmount != null;
  const fuelInvoice = extractFuelReimbursementFromText(normalizedTextBody);
  await ensureTollReconciliationSchema(pool);

  const updateTrip = (client, tollTotal) => client.query(
    `
      UPDATE trips
      SET
        expense_status = CASE
          WHEN COALESCE(expense_status, '') IN ('', 'pending', 'needs_review')
            THEN 'resolved'
          ELSE expense_status
        END,
        has_tolls = CASE
          WHEN $2::boolean THEN TRUE
          ELSE has_tolls
        END,
        toll_charged_total = CASE
          WHEN NOT toll_charged_manually AND $2::boolean AND $3::numeric IS NOT NULL
            THEN COALESCE($3::numeric, toll_charged_total)
          ELSE toll_charged_total
        END,
        toll_total = CASE
          WHEN NOT toll_charged_manually AND $2::boolean AND $3::numeric IS NOT NULL
            AND toll_total = toll_charged_total THEN $3::numeric
          ELSE toll_total
        END,
        toll_charged_manually = toll_charged_manually
          AND NOT ($2::boolean AND $3::numeric IS NOT NULL AND $3::numeric IS NOT DISTINCT FROM toll_charged_total),
        toll_review_status = CASE
          WHEN $2::boolean OR COALESCE(has_tolls, false) = TRUE THEN 'billed'
          ELSE toll_review_status
        END,
        fuel_reimbursement_total = CASE
          WHEN $4::numeric IS NOT NULL THEN $4::numeric
          ELSE fuel_reimbursement_total
        END,
        updated_at = NOW()
      WHERE id = $1
    `,
    [tripId, tollInvoice, tollTotal, fuelInvoice?.fuelTotal ?? null]
  );

  if (tollInvoice) {
    await withTripTollInvoiceTotal(pool, tripId, updateTrip);
  } else {
    await updateTrip(pool, null);
  }

  if (tollInvoice && invoiceMessageId != null) {
    await captureTripTollBillingSnapshot({
      tripId,
      invoiceMessageId,
      billedAt: invoiceTimestamp,
      billedAmount: tollAmount ?? 0,
    });
  }
}

function extractTripChangedFields(normalizedTextBody, subject = "", htmlBody = "") {
  const base = baseExtractFields(normalizedTextBody, subject, htmlBody);
  const text = normalizedTextBody || "";
  const lines = text.split("\n").map((s) => s.trim()).filter(Boolean);
  const newTripStartRaw =
    extractMatch(text, /New trip start on\s+(.+?)(?:\n|$)/i) ||
    extractMatch(text, /New pickup on\s+(.+?)(?:\n|$)/i);
  const newTripEndRaw =
    extractMatch(text, /New trip end on\s+(.+?)(?:\n|$)/i) ||
    extractMatch(text, /New return on\s+(.+?)(?:\n|$)/i);

  const changeSummary =
    extractMatch(text, /New trip end on (.+)/i, 0) ||
    extractMatch(text, /New trip start on (.+)/i, 0) ||
    extractMatch(text, /Here’s what .+ changed:\n(.+)/i);

  const newTotalEarningsRaw = extractMatch(
    text,
    /Your new total earnings will be \$([0-9,]+(?:\.\d{2})?)/i
  );

  let changeType = null;
  for (const line of lines) {
    if (/^Extending$/i.test(line)) {
      changeType = "extending";
      break;
    }
    if (/^Shortening$/i.test(line)) {
      changeType = "shortening";
      break;
    }
    if (/^Changing pickup$/i.test(line)) {
      changeType = "changing_pickup";
      break;
    }
    if (/^Changing return$/i.test(line)) {
      changeType = "changing_return";
      break;
    }
  }

  return {
    ...base,
    tripStart: parseTuroDateTime(newTripStartRaw) || base.tripStart,
    tripEnd: parseTuroDateTime(newTripEndRaw) || base.tripEnd,
    changeType,
    changeSummary: changeSummary || null,
    newTotalEarnings: parseMoney(newTotalEarningsRaw),
  };
}

function extractTripBookedFields(normalizedTextBody, subject = "", htmlBody = "") {
  return baseExtractFields(normalizedTextBody, subject, htmlBody);
}

function extractCancellationPayoutAmount(text) {
  const source = String(text || "");
  const patterns = [
    /you(?:'|\u2019|`)?ll receive payment of \$([0-9,]+(?:\.\d{2})?)/i,
    /you(?:'|\u2019|`)?ll receive \$([0-9,]+(?:\.\d{2})?)/i,
    /you(?:'|\u2019|`)?ll get \$([0-9,]+(?:\.\d{2})?)/i,
    /you(?:'|\u2019|`)?ve earned \$([0-9,]+(?:\.\d{2})?)/i,
    /you['â€™`]?ll receive payment of \$([0-9,]+(?:\.\d{2})?)/i,
    /you['â€™`]?ll receive \$([0-9,]+(?:\.\d{2})?)/i,
    /you will receive payment of \$([0-9,]+(?:\.\d{2})?)/i,
    /you will receive \$([0-9,]+(?:\.\d{2})?)/i,
    /you['â€™`]?ll get \$([0-9,]+(?:\.\d{2})?)/i,
    /you will get \$([0-9,]+(?:\.\d{2})?)/i,
    /you earned \$([0-9,]+(?:\.\d{2})?)/i,
    /you['â€™`]?ve earned \$([0-9,]+(?:\.\d{2})?)/i,
    /host earnings[:\s]+\$([0-9,]+(?:\.\d{2})?)/i,
    /your earnings[:\s]+\$([0-9,]+(?:\.\d{2})?)/i,
    /cancell?ation (?:payout|payment|earnings|fee)[:\s]+\$([0-9,]+(?:\.\d{2})?)/i,
    /(?:payout|payment|earnings) (?:of|for) \$([0-9,]+(?:\.\d{2})?)/i,
    /updated earnings[:\s]+\$([0-9,]+(?:\.\d{2})?)/i,
    /new earnings[:\s]+\$([0-9,]+(?:\.\d{2})?)/i,
  ];

  for (const pattern of patterns) {
    const amount = parseMoney(source.match(pattern)?.[1]);
    if (amount != null) return roundMoney(amount);
  }

  const positiveAmount = Array.from(
    source.matchAll(/\$([0-9,]+(?:\.\d{2})?)/g)
  )
    .map((match) => parseMoney(match[1]))
    .filter((amount) => amount != null && amount > 0)
    .pop();

  if (positiveAmount != null) return roundMoney(positiveAmount);

  return null;
}

function extractTripCanceledFields(normalizedTextBody, subject = "", htmlBody = "") {
  const base = baseExtractFields(normalizedTextBody, subject, htmlBody);
  const text = String(normalizedTextBody || "");
  const noPaymentCancellation =
    /\bwon(?:'|\u2019|`)?t\b/i.test(text) &&
    /\breceive any payment\b/i.test(text);

  const cancellationReason =
    extractMatch(
      normalizedTextBody,
      /We’re sorry things didn’t work out\.(.+?)Reply\s+https?:\/\//is,
      1
    ) ||
    extractMatch(
      normalizedTextBody,
      /We'?re sorry things didn’t work out\.(.+?)Reply\s+https?:\/\//is,
      1
    ) ||
    extractMatch(normalizedTextBody, /because .+/i, 0);

  let cancellationPayoutAmount;

  cancellationPayoutAmount =
    noPaymentCancellation ||
    /you won['â€™`]?t receive any payment/i.test(text) ||
    /won['â€™`]?t be charged,\s*and you won['â€™`]?t receive any payment/i.test(text)
      ? 0
      : extractCancellationPayoutAmount(text);

  return {
    ...base,
    cancellationReason: cancellationReason ? cancellationReason.trim() : null,
    cancellationPayoutAmount,
  };

  /*
  if (
    /you won['’`]?t receive any payment/i.test(text) ||
    /won['’`]?t be charged,\s*and you won['’`]?t receive any payment/i.test(text)
  ) {
    cancellationPayoutAmount = 0;
  } else {
    const payoutRaw =
      extractMatch(text, /you['’`]?ll receive payment of \$([0-9,]+(?:\.\d{2})?)/i) ||
      extractMatch(text, /you['’`]?ll receive \$([0-9,]+(?:\.\d{2})?)/i) ||
      extractMatch(text, /updated earnings[:\s]+\$([0-9,]+(?:\.\d{2})?)/i) ||
      extractMatch(text, /new earnings[:\s]+\$([0-9,]+(?:\.\d{2})?)/i);

    if (payoutRaw) {
      cancellationPayoutAmount = parseMoney(payoutRaw);
    } else if (
      /^turo has cancelled .+ trip with your /i.test(subjectText) ||
      /turo cancelled .+ trip/i.test(text)
    ) {
      cancellationPayoutAmount = 0;
    }
  }

  return {
    ...base,
    cancellationReason: cancellationReason ? cancellationReason.trim() : null,
    cancellationPayoutAmount,
  };
  */
}

function extractPaymentFields(normalizedTextBody, subject = "", htmlBody = "") {
  return baseExtractFields(normalizedTextBody, subject, htmlBody);
}

function extractTripRatedFields(normalizedTextBody, subject = "", htmlBody = "") {
  return baseExtractFields(normalizedTextBody, subject, htmlBody);
}

function extractGenericFields(normalizedTextBody, subject = "", htmlBody = "") {
  return baseExtractFields(normalizedTextBody, subject, htmlBody);
}

function extractStructuredFieldsByType(
  messageType,
  normalizedTextBody,
  subject = "",
  htmlBody = ""
) {
  switch (messageType) {
    case "guest_message":
      return extractGuestMessageFields(normalizedTextBody, subject, htmlBody);
    case "secondary_driver_added":
      return extractSecondaryDriverFields(normalizedTextBody, subject, htmlBody);
    case "trip_changed":
      return extractTripChangedFields(normalizedTextBody, subject, htmlBody);
    case "trip_canceled":
      return extractTripCanceledFields(normalizedTextBody, subject, htmlBody);
    case "trip_booked":
      return extractTripBookedFields(normalizedTextBody, subject, htmlBody);
    case "payment_notice":
      return extractPaymentFields(normalizedTextBody, subject, htmlBody);
    case "reimbursement_invoice":
      return extractReimbursementFields(normalizedTextBody, subject, htmlBody);
    case "trip_rated":
      return extractTripRatedFields(normalizedTextBody, subject, htmlBody);
    default:
      return extractGenericFields(normalizedTextBody, subject, htmlBody);
  }
}

function shouldCreateTripStub({
  messageType,
  subject = "",
  normalizedTextBody = "",
  extracted = {},
}) {
  if (!extracted?.reservationId) {
    return false;
  }

  if (
    messageType === "renter_activity" ||
    isRenterSideTuroActivity({ subject, normalizedTextBody })
  ) {
    return false;
  }

  if (messageType !== "turo_notification") {
    return true;
  }

  const subjectText = String(subject || "").trim();
  const bodyText = String(normalizedTextBody || "");
  const vehicleName = String(extracted?.vehicleName || "").trim();
  const guestName = String(extracted?.guestName || "").trim();

  const renterSideSignals = [
    /^you[â€™']re booked!/i,
    /\babout their\b/i,
    /\byour trip with\b/i,
    /\bowned by:\b/i,
    /\bsend .+ a message:\s*https?:\/\/turo\.com\/reservation\//i,
  ];

  const combined = `${subjectText}\n${bodyText}`;
  if (renterSideSignals.some((pattern) => pattern.test(combined))) {
    return false;
  }

  if (!guestName && vehicleName) {
    return false;
  }

  return Boolean(
    guestName ||
      extracted?.tripStart ||
      extracted?.tripEnd ||
      extracted?.tripDetailsUrl
  );
}

async function saveMessage(message) {
  await ensureMessageRuntimeSchema();

  const cleanedTextBody = cleanTextBody(message.textBody);
  const cleanedHtmlBody = cleanHtmlBody(message.htmlBody);
  const cleanedRawHeaders = cleanHeaders(message.rawHeaders);
  const normalizedTextBody = normalizeTextBodyForAnalysis(cleanedTextBody);
  const messageType = classifyMessageType(message.subject, normalizedTextBody);

  const amount = extractAmount({
    subject: message.subject,
    textBody: cleanedTextBody,
    htmlBody: cleanedHtmlBody,
    rawHeaders: cleanedRawHeaders,
  });

  const extracted = extractStructuredFieldsByType(
    messageType,
    normalizedTextBody,
    message.subject,
    cleanedHtmlBody
  );

  // Cancellation notices replace the booked revenue. Until Turo explicitly
  // states a cancellation payout, the reservation's actual value is zero.
  const effectiveAmount =
    messageType === "trip_canceled"
      ? extracted?.cancellationPayoutAmount ?? 0
      : amount;
  const initialStatus = messageType === "renter_activity" ? "read" : "unread";

  const query = `
    INSERT INTO messages (
      message_id,
      mailbox,
      imap_uid,
      subject,
      from_header,
      to_header,
      date_header,
      message_timestamp,
      content_type_header,
      flags,
      text_body,
      html_body,
      normalized_text_body,
      raw_headers,
      raw_source,
      status,
      amount,
      message_type,
      guest_name,
      guest_phone,
      guest_profile_url,
      vehicle_name,
      vehicle_year,
      vehicle_listing_url,
      vehicle_listing_id,
      vehicle_image_url,
      reservation_id,
      trip_start,
      trip_end,
      pickup_location,
      return_location,
      mileage_included,
      guest_message,
      reply_url,
      trip_details_url
    )
    VALUES (
      $1,  $2,  $3,  $4,  $5,
      $6,  $7,  $8,  $9,  $10,
      $11, $12, $13, $14, $15,
      $16, $17, $18, $19, $20,
      $21, $22, $23, $24, $25,
      $26, $27, $28, $29, $30,
      $31, $32, $33, $34, $35
    )
    ON CONFLICT (message_id) DO NOTHING
    RETURNING
      id,
      message_id,
      amount,
      message_type,
      guest_name,
      guest_profile_url,
      vehicle_name,
      vehicle_year,
      vehicle_listing_url,
      vehicle_listing_id,
      vehicle_image_url,
      reservation_id,
      trip_start,
      trip_end,
      pickup_location,
      return_location,
      mileage_included,
      trip_details_url;
  `;

  const values = [
    clean(message.messageId) || null,
    clean(message.mailbox) || null,
    message.uid || null,
    clean(message.subject) || null,
    clean(message.fromHeader) || null,
    clean(message.toHeader) || null,
    clean(message.dateHeader) || null,
    message.messageTimestamp || null,
    clean(message.contentTypeHeader) || null,
    message.flags?.length ? message.flags : null,
    cleanedTextBody,
    cleanedHtmlBody,
    normalizedTextBody,
    cleanedRawHeaders,
    message.rawSource || null,
    initialStatus,
    effectiveAmount,
    messageType,
    extracted.guestName,
    extracted.guestPhone,
    extracted.guestProfileUrl,
    extracted.vehicleName,
    extracted.vehicleYear,
    extracted.vehicleListingUrl,
    extracted.vehicleListingId,
    extracted.vehicleImageUrl,
    extracted.reservationId,
    extracted.tripStart,
    extracted.tripEnd,
    extracted.pickupLocation,
    extracted.returnLocation,
    extracted.mileageIncluded,
    extracted.guestMessage,
    extracted.replyUrl,
    extracted.tripDetailsUrl,
  ];

  const result = await pool.query(query, values);
  const savedMessage = result.rows[0] || null;

  if (!savedMessage) {
    return null;
  }

  const isRenterActivity = messageType === "renter_activity";
  let trip = isRenterActivity ? null : await upsertTripFromMessage(savedMessage);

  if (!trip?.id && savedMessage.reservation_id) {
    const existingTrip = await pool.query(
      `
        SELECT id
        FROM trips
        WHERE reservation_id = $1
          AND deleted_at IS NULL
        LIMIT 1
      `,
      [savedMessage.reservation_id]
    );

    trip = existingTrip.rows[0] || null;
  }

  if (
    !trip?.id &&
    shouldCreateTripStub({
      messageType,
      subject: message.subject,
      normalizedTextBody,
      extracted,
    })
  ) {
    const stubTrip = await pool.query(
      `
        INSERT INTO trips (
          reservation_id,
          vehicle_name,
          guest_name,
          status,
          created_from_message_id,
          last_message_id,
          turo_vehicle_id
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (reservation_id)
        DO UPDATE SET
          turo_vehicle_id = COALESCE(EXCLUDED.turo_vehicle_id, trips.turo_vehicle_id),
          last_message_id = EXCLUDED.last_message_id,
          updated_at = now()
        RETURNING id
      `,
      [
        savedMessage.reservation_id,
        savedMessage.vehicle_name || null,
        savedMessage.guest_name || null,
        "message_only_stub",
        savedMessage.message_id,
        savedMessage.message_id,
        savedMessage.vehicle_listing_id || null,
      ]
    );

    trip = stubTrip.rows[0] || null;
  }

  if (trip?.id) {
    await pool.query(
      `UPDATE messages SET trip_id = $1 WHERE id = $2`,
      [trip.id, savedMessage.id]
    );

    await applyTripCloseoutSignalsFromMessage({
      tripId: trip.id,
      messageType,
      subject: message.subject,
      normalizedTextBody,
      invoiceMessageId: savedMessage.id,
      invoiceTimestamp:
        savedMessage.message_timestamp || savedMessage.created_at || new Date(),
    });
  }

  return savedMessage;
}

async function backfillGuestMessageBodies() {
  await ensureMessageRuntimeSchema();
  const { rows } = await pool.query(`
    SELECT id, guest_message, normalized_text_body, html_body
    FROM messages
    WHERE message_type = 'guest_message'
      AND (normalized_text_body IS NOT NULL OR html_body IS NOT NULL)
      AND strpos(COALESCE(guest_message, ''), chr(10)) = 0
    ORDER BY id DESC
    LIMIT 1000
  `);

  let repaired = 0;
  for (const row of rows) {
    const previous = row.guest_message?.trim();
    const full = getGuestMessage(row.normalized_text_body, row.html_body);
    if (!full || (previous && !full.startsWith(`${previous}\n`))) continue;
    const update = await pool.query(`
      UPDATE messages SET guest_message = $2
      WHERE id = $1 AND guest_message IS NOT DISTINCT FROM $3
    `, [row.id, full, row.guest_message]);
    repaired += update.rowCount;
  }
  console.log(`[messages] guest message body backfill | scanned=${rows.length} repaired=${repaired}`);
}

async function backfillTripLocationsFromStoredMessages() {
  await ensureMessageRuntimeSchema();
  const { rows } = await pool.query(`SELECT id,reservation_id,subject,
      COALESCE(NULLIF(normalized_text_body, ''), text_body) AS normalized_text_body,html_body
    FROM messages
    WHERE reservation_id IS NOT NULL
      AND (normalized_text_body IS NOT NULL OR text_body IS NOT NULL OR html_body IS NOT NULL)
      AND (NULLIF(TRIM(pickup_location),'') IS NULL OR LOWER(TRIM(pickup_location)) = 'unknown'
        OR NULLIF(TRIM(return_location),'') IS NULL OR LOWER(TRIM(return_location)) = 'unknown')
      AND COALESCE(message_type,'') IN ('trip_booked','trip_changed','turo_notification','renter_activity')
    ORDER BY COALESCE(message_timestamp,created_at) DESC NULLS LAST
    LIMIT 5000`);

  let repairedMessages = 0;
  for (const row of rows) {
    if (isRenterSideTuroActivity({ subject: row.subject, normalizedTextBody: row.normalized_text_body })) continue;
    const extracted = baseExtractFields(
      row.normalized_text_body,
      row.subject || "",
      row.html_body || ""
    );
    if (!extracted.pickupLocation && !extracted.returnLocation) continue;
    const result = await pool.query(`UPDATE messages SET
        pickup_location=CASE WHEN NULLIF(TRIM(pickup_location),'') IS NULL OR LOWER(TRIM(pickup_location)) = 'unknown'
          THEN COALESCE($2,pickup_location) ELSE pickup_location END,
        return_location=CASE WHEN NULLIF(TRIM(return_location),'') IS NULL OR LOWER(TRIM(return_location)) = 'unknown'
          THEN COALESCE($3,return_location) ELSE return_location END
      WHERE id=$1`, [row.id, extracted.pickupLocation, extracted.returnLocation]);
    repairedMessages += result.rowCount;
  }

  const repairedTrips = await pool.query(`WITH locations AS (
      SELECT reservation_id,
        (ARRAY_AGG(pickup_location ORDER BY COALESCE(message_timestamp,created_at) DESC)
          FILTER (WHERE NULLIF(TRIM(pickup_location),'') IS NOT NULL AND LOWER(TRIM(pickup_location)) <> 'unknown'))[1] AS pickup_location,
        (ARRAY_AGG(return_location ORDER BY COALESCE(message_timestamp,created_at) DESC)
          FILTER (WHERE NULLIF(TRIM(return_location),'') IS NOT NULL AND LOWER(TRIM(return_location)) <> 'unknown'))[1] AS return_location
      FROM messages
      WHERE reservation_id IS NOT NULL
      GROUP BY reservation_id
    )
    UPDATE trips t SET
      pickup_location=CASE
        WHEN locations.pickup_location IS NOT NULL
          AND (NULLIF(TRIM(t.pickup_location),'') IS NULL OR LOWER(TRIM(t.pickup_location)) IN ('park my share','unknown'))
        THEN locations.pickup_location
        ELSE t.pickup_location
      END,
      return_location=CASE
        WHEN locations.return_location IS NOT NULL
          AND (NULLIF(TRIM(t.return_location),'') IS NULL OR LOWER(TRIM(t.return_location)) IN ('park my share','unknown'))
        THEN locations.return_location
        ELSE t.return_location
      END,
      updated_at=CASE WHEN ((NULLIF(TRIM(t.pickup_location),'') IS NULL OR LOWER(TRIM(t.pickup_location)) IN ('park my share','unknown'))
          AND locations.pickup_location IS NOT NULL)
        OR ((NULLIF(TRIM(t.return_location),'') IS NULL OR LOWER(TRIM(t.return_location)) IN ('park my share','unknown'))
          AND locations.return_location IS NOT NULL)
        THEN NOW() ELSE t.updated_at END
    FROM locations
    WHERE t.reservation_id=locations.reservation_id
      AND (((NULLIF(TRIM(t.pickup_location),'') IS NULL OR LOWER(TRIM(t.pickup_location)) IN ('park my share','unknown'))
          AND locations.pickup_location IS NOT NULL)
        OR ((NULLIF(TRIM(t.return_location),'') IS NULL OR LOWER(TRIM(t.return_location)) IN ('park my share','unknown'))
          AND locations.return_location IS NOT NULL))`);

  console.log(`[messages] trip location backfill | scanned=${rows.length} repairedMessages=${repairedMessages} repairedTrips=${repairedTrips.rowCount}`);
  return { scanned: rows.length, repairedMessages, repairedTrips: repairedTrips.rowCount };
}

async function backfillCanceledTripAmountsFromStoredMessages() {
  await ensureMessageRuntimeSchema();
  const { rows } = await pool.query(`SELECT id,reservation_id,subject,normalized_text_body,html_body
    FROM messages
    WHERE reservation_id IS NOT NULL
      AND COALESCE(message_type,'') = 'trip_canceled'
    ORDER BY COALESCE(message_timestamp,created_at) ASC NULLS LAST
    LIMIT 5000`);

  let repairedMessages = 0;
  for (const row of rows) {
    const extracted = extractTripCanceledFields(
      row.normalized_text_body || "",
      row.subject || "",
      row.html_body || ""
    );
    const cancellationAmount = extracted.cancellationPayoutAmount ?? 0;
    const result = await pool.query(
      `UPDATE messages SET amount=$2 WHERE id=$1 AND amount IS DISTINCT FROM $2`,
      [row.id, cancellationAmount]
    );
    repairedMessages += result.rowCount;
  }

  const repairedTrips = await pool.query(`WITH latest_cancellation AS (
      SELECT DISTINCT ON (reservation_id)
        reservation_id,
        COALESCE(amount, 0) AS cancellation_amount
      FROM messages
      WHERE reservation_id IS NOT NULL
        AND COALESCE(message_type,'') = 'trip_canceled'
      ORDER BY reservation_id, COALESCE(message_timestamp,created_at) DESC NULLS LAST, id DESC
    )
    UPDATE trips t SET
      amount=latest_cancellation.cancellation_amount,
      updated_at=NOW()
    FROM latest_cancellation
    WHERE t.reservation_id=latest_cancellation.reservation_id
      AND (LOWER(COALESCE(t.status,''))='canceled'
        OR LOWER(COALESCE(t.workflow_stage,''))='canceled'
        OR t.canceled_at IS NOT NULL)
      AND t.amount IS DISTINCT FROM latest_cancellation.cancellation_amount`);

  console.log(`[messages] canceled trip amount backfill | scanned=${rows.length} repairedMessages=${repairedMessages} repairedTrips=${repairedTrips.rowCount}`);
  return { scanned: rows.length, repairedMessages, repairedTrips: repairedTrips.rowCount };
}

module.exports = saveMessage;
module.exports.applyTripCloseoutSignalsFromMessage = applyTripCloseoutSignalsFromMessage;
module.exports.extractFuelReimbursementFromText = extractFuelReimbursementFromText;
module.exports.extractTripLocations = extractTripLocations;
module.exports.extractTripLocationsFromText = (text) => extractTripLocations(String(text || "").split("\n"));
module.exports.extractTripLocationsFromHtml = (html) =>
  extractTripLocations(
    htmlToStructuredText(html)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
  );
module.exports.backfillTripLocationsFromStoredMessages = backfillTripLocationsFromStoredMessages;
module.exports.backfillGuestMessageBodies = backfillGuestMessageBodies;
module.exports.backfillCanceledTripAmountsFromStoredMessages =
  backfillCanceledTripAmountsFromStoredMessages;

