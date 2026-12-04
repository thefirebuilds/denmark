import assert from "node:assert/strict";
import test from "node:test";
import { splitGuestMessage } from "./guestMessageDisplay.js";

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
