# Operations Forecast

Open **Metrics → Operations Forecast**. The report opens on the next 14 days with a 90-day history. It uses Central time for the calendar, capacity, and trip windows.

## First use

1. Review **Forecast settings**. The initial schedule assumes one operator, three hours per weekday and six hours per weekend day. The working windows, preparation deadlines, return flexibility, contingency, travel and activity durations are provisional.
2. Verify the advance notice, minimum and maximum trip length, turnaround buffer, airport eligibility, blackout dates, and snoozed state for each listing you want to include in predicted bookings. The forecast uses existing active fleet and maintenance blocking flags as well. Existing reservations appear immediately. An unverified listing contributes its scheduled work and remains outside incremental demand.
3. Review the daily chart and select a date to inspect the operational timeline. The chart displays scheduled labor, conditional labor, and expected incremental labor. The total and probability columns reflect complete simulated outcomes. A scheduling conflict can appear on a day with plenty of daily capacity when the required work cannot fit the available windows.
4. Use **What-if scenario** to compare readiness, snoozing, booking constraints, capacity, temporary unavailable time, cleaning and travel. The comparison uses the same input evidence, evaluation time and seeds. Scenario controls affect the simulation only.
5. Use **Log actual labor** for quick durations or the optional timer. Work time is Central. Completed and explicitly skipped activities can inform estimates when learning is enabled. The manual setting on each activity keeps its configured estimate. Recent submitted entries appear below the form.

## How to configure time and travel

The settings editor begins with the current weekday schedules, date overrides, and travel rules. Weekdays are ordered Monday through Sunday. A schedule uses `capacity` in hours, `windows` as pairs of `HH:mm` times, and `unavailable` as pairs of times. Unavailable windows take precedence. A window ending earlier than it starts crosses midnight. A date override uses a `YYYY-MM-DD` key. A travel rule uses `location` as a case-insensitive substring, `from` and `to` as local hours, and `minutes` for the full round trip.

The activity settings use minutes and a probability. Minimum, configured and maximum duration specify a triangular distribution. A fixed estimate uses the same value for all three. The defaults are 15 minutes for return inspection, 25 for interior cleaning, 15 for exterior cleaning, 15 for refueling, 15 for pre-trip inspection, 10 for preparation, 5 for administration, 75 for airport delivery, 75 for airport retrieval, and 45 for heavy cleaning. Exterior cleaning, refueling and heavy cleaning initially use assumed probabilities of 50%, 35% and 10%. The other activities apply whenever their event and readiness rules apply.

## Forecast and evidence

The model resamples comparable historical booking weekdays as complete blocks. It uses the observed time of booking, lead time, rental length, and airport classification. It weights recent observations by limiting the weekday pool to the most recent 26 matching days. Where dated idle exposure is available it scales the block volume using the historical eligible exposure proxy. Vehicles with enough observed bookings get a bounded demand weight smoothed toward the fleet average. Sparse samples fall back to pooled days or committed work only.

When booking timestamps are sparse, the model can forecast from at least five completed rental windows over at least 14 observed days. It resamples weekday departure patterns and uses each sampled rental length to place its corresponding return. Occupancy and verified listing rules still constrain the simulated schedule. This mode estimates departures, returns and workload even when the upcoming schedule is empty. Booking creation probabilities are unavailable in this mode.

Simulations keep existing reservations in the vehicle schedule, enforce spacing and listing rules, and allocate flexible work into 15-minute operator windows. Airport and configured location travel occupy contiguous time around the handoff. Contingency occupies the operator’s schedule. Daily active labor, travel, expected workload, upper percentiles and schedule conflicts are reported separately. The illustrative timeline is a sample, and airport consolidations require independent transport arrangements.

The idle inventory count covers active, trip-eligible fleet vehicles with neither an ongoing rental nor a future reservation. Check-in and expense reconciliation are post-return states. Vehicle downtime, snoozing and unverified listing restrictions constrain simulated bookings separately. Airport travel recognizes AUS, ABIA, Austin-Bergstrom, Parking Spot West and its Highway 71 address. A late-evening airport delivery uses the configured round-trip time before pickup and can flag a conflict outside working hours.

Denmark uses booking confirmation message timestamps, trip edits, scheduled trip boundaries, telemetry-observed returns and available start observations. It uses fleet acquisition and retirement dates where populated, current booking eligibility and maintenance blocking flags, open readiness tasks, and ready-for-handoff status. The booking and departure counts use distinct timestamps. History includes zero-event days within the observed period.

Historic listing restrictions, downtime, precise readiness, and full reservation state at arbitrary past dates are incomplete. Ownership dates and occupancy support an **idle exposure proxy**. Bookings before the first observed intake and the incomplete ends of idle intervals are excluded from duration and lead-time samples where those endpoints are unavailable. Seasonal modeling is omitted. Historical and forecast activity durations are estimates until actuals are recorded. Sparse measured samples leave the configuration in control. The model supports one operator.

## Storage and validation

The report initializes `operations_labor_entries` and `operations_forecast_snapshots` in PostgreSQL on first use. The app role needs the same DDL permissions used by Denmark’s other runtime schema initialization. Preferences use the existing `app_settings` table. Base forecasts are versioned by input revisions and calculation time. Workers run simulations off the request thread. Saved reports can be served while refreshing, and the scheduler refreshes the default report periodically.

Forecast accuracy is evaluated prospectively after periods finish. Historical backtesting would require a complete as-of booking and listing history. Departure and return accuracy uses available trip records with scheduled fallback. Labor error and coverage use only days with completed labor entries and may reflect partial logging. Surge calibration requires dated booking evidence. The report compares departure error with committed-only, weekday, and exposure-adjusted baselines.

The optional briefing uses the configured OpenAI integration with aggregate inputs and saves its validated structured output against the forecast version. The report calculates its statistics independently. Use **Generate AI briefing** or **Refresh AI briefing** when you want a new briefing.
