export function splitGuestMessage(body) {
  const normalized = body.trim().replace(/\r\n?/g, "\n");
  const footer = /\s+Reply\s+(?:<?https?:\/\/\S+\s+)?Booked\s+trip\s+(.+?)\s+Trip\s+start\s*:?\s+(.+?)\s+Trip\s+end\s*:?\s+(.+?)(?=\s+(?:You\s+earn|Distance\s+included)\b|$)(?:\s+You\s+earn\s*:?\s+(.+?)(?=\s+Distance\s+included\b|$))?(?:\s+Distance\s+included\s*:?\s+(.+))?$/is.exec(normalized);
  const text = (footer ? normalized.slice(0, footer.index) : normalized)
    .split(/\n(?:[ \t]*\n)+/)
    .map(compactWhitespace)
    .join("\n\n");

  if (!footer) return { text, trip: null };

  const [vehicle, start, end, earnings, distance] = footer.slice(1).map(compactWhitespace);
  return { text, trip: { vehicle, start, end, earnings, distance } };
}

export function splitGuestThread(messages) {
  const entries = messages.map(message => ({
    ...message,
    ...splitGuestMessage(message.guest_message || message.subject || "Guest message"),
  }));
  return { entries, trip: entries.findLast(entry => entry.trip)?.trip };
}

function compactWhitespace(text = "") {
  return text.replace(/\s+/g, " ").trim();
}
