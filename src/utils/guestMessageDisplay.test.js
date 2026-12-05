import assert from "node:assert/strict";
import test from "node:test";
import { splitGuestMessage, splitGuestThread } from "./guestMessageDisplay.js";

test("formats a booked trip footer from flattened or multiline messages", () => {
  const lines = [
    "Yes please", "Reply", "Booked trip", "Honda Fit 2016",
    "Trip start", "12/4/26 11:30 AM", "Trip end", "12/11/26 5:30 PM",
    "You earn", "$243.01", "Distance included", "1,600 miles",
  ];

  for (const separator of [" ", "\r\n"]) {
    assert.deepEqual(splitGuestMessage(lines.join(separator)), {
      text: "Yes please",
      trip: {
        vehicle: "Honda Fit 2016",
        start: "12/4/26 11:30 AM",
        end: "12/11/26 5:30 PM",
        earnings: "$243.01",
        distance: "1,600 miles",
      },
    });
  }
});

test("joins wrapped lines, preserves paragraphs, and keeps ordinary mentions of Reply", () => {
  assert.deepEqual(splitGuestMessage("Can you\r\nreply here?\r\n\r\nThanks!"), {
    text: "Can you reply here?\n\nThanks!",
    trip: null,
  });
});

test("a thread keeps every message and uses only the newest available trip details", () => {
  const footer = "Reply Booked trip Hyundai Veloster 2016 Trip start 11/30/26 2:30 PM Trip end";
  const messages = [
    { id: 1, timestamp: "2026-12-05T16:10:00Z", guest_message: `Can I extend? ${footer} 12/6/26 2:30 PM You earn $187.80` },
    { id: 2, timestamp: "2026-12-05T16:15:00Z", guest_message: `That worked. ${footer} 12/12/26 2:30 PM You earn $356.50` },
    { id: 3, timestamp: "2026-12-05T16:17:00Z", guest_message: "Thanks!" },
  ];
  const { entries, trip } = splitGuestThread(messages);
  assert.deepEqual(entries.map(entry => entry.text), ["Can I extend?", "That worked.", "Thanks!"]);
  assert.deepEqual(entries.map(entry => entry.timestamp), messages.map(message => message.timestamp));
  assert.equal(trip.end, "12/12/26 2:30 PM");
  assert.equal(trip.earnings, "$356.50");
});
