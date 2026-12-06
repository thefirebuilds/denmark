# Usage Guide

This guide describes Denmark from the operator's point of view.

## Daily Start

1. Open the Dispatch board.
2. Review urgent open trips first.
3. Check unread messages and invoice/reimbursement notices.
4. Review Fleet Snapshot for cars out, cars available soon, and cars needing attention.
5. Open Maintenance Queue for tasks grouped by availability.
6. Check Fleet Map if location or telemetry freshness matters.

## Dispatch

The Dispatch board is the live queue. It is most useful for:

- upcoming pickups
- in-progress trips
- overdue closeouts
- unconfirmed or message-only reservations
- trips with blockers
- trips needing stage transitions

When a trip is completed, Denmark should return the operator to the live queue.

## Messages

Messages collect Turo email and Android notification bridge events.

Use the message queue to:

- find unread customer messages
- acknowledge operational notices
- edit the linked trip
- convert notes/issues into maintenance todos
- resolve maintenance notices
- mark individual or grouped items read
- draft, edit, and copy a guest reply, then send it through Turo. AI suggestions require configured OpenAI access. Approved replies can be saved as examples for future suggestions.

The **Guest rating reminder** appears 24 hours after the scheduled end of a started trip when Denmark has no recorded guest rating. Check Turo before sending the draft. Choose **Mark as sent** after sending it, or **Rating received** if Turo already shows a rating. The latter updates the trip's rating flag. The card also clears when Denmark detects a rating or the 10-day review window ends.

An admin can edit booking welcomes, return instructions, the day-after check-in, and rating follow-ups in **Settings > Guest Message Templates**. Use **Insert variable** to add the guest name, vehicle, reservation ID, or location details at the cursor. Saved changes apply to new drafts and queue drafts without local edits.

If unread items reappear after being marked read, that is usually a matching/deduplication bug or an item being recreated by an interval job.

## Fleet Snapshot

Fleet Snapshot is the quickest view of every car:

- current status
- current or estimated odometer
- availability window
- geo-location label if inside a configured location
- maintenance pressure
- 7-day utilization
- expanded mini-map and recent path context

Use telemetry odometer as a suggestion only. Manual trip audit remains the source of truth when the operator has corrected values.

## Fleet Map

Fleet Map shows:

- vehicle location
- configured location circles
- location labels
- telemetry freshness
- cars inside named locations
- recent activity and previous recorded paths for a selected vehicle's active trip

Select a vehicle to open its latest recorded activity. Above the map, choose a dated activity, use **Previous activity** or **Next activity**, or select **Full trip** for all loaded paths. The map loads up to the latest 5,000 GPS snapshots attributed to that trip.

If labels overlap or a location appears wrong, check Settings > Locations first.

## Maintenance Queue

Maintenance Queue is organized by vehicle availability. It should help answer:

```text
What can I fix today, and what has to wait until the car returns?
```

Tasks may come from:

- recurring maintenance rules
- customer notes
- Android/Turo notifications
- diagnostics
- manual todos

Click a todo to expand details, blockers, status, close action, or reassignment.

## Trip Ledger

Trip Ledger is for historical review and reconciliation:

- trip income and expenses
- tolls
- reimbursements
- start/end odometer
- DIMO OBD odometer suggestion when available
- GPS/path mini-map
- trip audit notes
- [telemetry review and export](trip-telemetry-review.md) with stored snapshots, signals, and DIMO incident records where available

Manual odometer corrections are authoritative. DIMO OBD values are strong suggestions when the vehicle reliably reports them. GPS estimate is a fallback.

## Metrics

Choose **Edit layout** to rearrange the dashboard cards. Drag a card by its handle, or use the arrow buttons on a keyboard or touch screen. **Save layout** keeps the order in this browser. **Reset order** restores the original order after you save it.

Metrics help with:

- utilization
- vehicle profitability
- trip length and income patterns
- toll matching
- off-trip/unallocated miles
- business settings and vehicle profiles
- **Guest ratings** shows received and open counts for trips ending in the selected range. Open trips have ended without a recorded rating and are still within the 10-day review window. Sending the follow-up leaves the rating open. Counts update with the saved summary report.
- monthly profit/loss comparisons, capital recovery, and Revenue vs. Total Spend

Under **Revenue vs. Total Spend**, change the history range to inspect the Daily Spend Gap. The High and Low markers show exact dollar amounts for the visible range. The payoff outlook projects from recent net pace. [Saved reports](saved-metrics.md) can take time to calculate or refresh.

Unallocated miles should be understood as:

```text
total miles - trip miles - off-trip miles
```

When available, OBD suggestions can help explain gaps but should not override manual audit decisions.

## Settings

- **Setup Checklist** and **Users & Access** cover tenant readiness, invites, and roles.
- **Authentication**, **Messages & Inbox**, **Alerts**, and **Integrations** cover OAuth, IMAP intake, the notification bridge, SMS, and provider connections.
- **Fleet**, **Trips & Dispatch**, **Maintenance**, and **Locations** cover vehicles, queue ordering, maintenance, telemetry, and geofences.
- **Expenses**, **Marketplace**, **Website**, and **AI Prompts** cover categories, listing screening, public availability, and AI configuration.
- **Website** shows when Denmark last compared the public availability feed with its own schedule. With the public availability integration enabled, Denmark checks every 15 minutes and adds a Messages notice if vehicle availability differs or the public feed cannot be read. **Push Now** verifies the result after publishing. A matching check clears the notice.
- **Backup & Restore** and **Advanced / Logs** cover data recovery and server logs.

## Backup And Restore

Use **Settings > Backup & Restore**. Database administrators can download an immediate export, create a saved backup in the background, or download the latest [scheduled or on-demand saved backup](weekly-database-backups.md).

Recommended habit:

- create a backup after initial setup
- create a backup before major imports/restores
- download a backup periodically
- validate staged restore files before restoring

Restore replaces tenant data.
