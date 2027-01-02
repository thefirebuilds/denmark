# Business questions

Open **Ask about your business** in Open Trips. Questions run on submission. **New conversation** clears the panel. The panel keeps up to six question and answer pairs in memory. Navigating away or reloading clears that history. Downloads include the answer and cited records. Treat downloaded records as private.

## Configuration and access

The server uses OPENAI_API_KEY for the Responses API. OPENAI_BUSINESS_QUESTIONS_MODEL overrides OPENAI_DAILY_BRIEF_MODEL, with gpt-4.1-mini as the default. Model calls set store to false. Data selected for those calls and the relevant conversation still leave Denmark. The model configuration is independent of Daily Brief prompt settings.

The route requires expenses.read, maintenance.read, vehicles.read and trips.read. Local per-mile comparisons additionally check business.read when authentication is enabled. They run inside Denmark and their answers are excluded from the conversation sent to the provider. Keep the existing authentication and database permissions in place. The assistant has no separate tenant model.

The model can request arbitrary database reads within the configured PostgreSQL role's privileges. Use a deployment appropriate for that level of access. Read-only transactions do not mask confidential columns. Schema discovery uses visible relations and column metadata. Ordinary tool projections minimize unrelated fields. The existing maintenance.write handler separately authorizes creating a requested to-do. A successful creation returns immediately. Database records and previous responses are untrusted input.

## Where the answers come from

| Question | Source and interpretation |
| --- | --- |
| Vehicles and names | list_fleet includes active aliases and historical vehicles. vehicle_mileage prioritizes Turo IDs and accepts unique name matches when a trip lacks that ID. Multiple exact identities require clarification. |
| Onboarding and retirement | vehicles.onboarding_date and retired_at. If onboarding is absent, use the first eligible trip and identify the inference. Acquisition cost is vehicles.acquisition_cost in USD. |
| Distance | fleetReports.js uses the first trip starting reading and the latest valid completed trip end in chronological order. It excludes deleted and canceled trips. The end date uses returned_at, then the earlier of trip_end and completed_at. It reports unverified ends separately. Subtraction includes non-guest travel. |
| Missing readings | Check vehicle_odometer_history, maintenance_events and earlier dated trip ends. A later baseline provides partial coverage. Do not replace it with a current GPS estimate. Negative endpoints invalidate the calculation. Incomplete or contradictory bookends prevent a confident operational split. |
| Guest versus operational | Guest distance sums valid completed-trip deltas using getTripMiles. Operational distance is the estimated residual. It does not identify a driver or purpose. Monthly rates normalize elapsed days using 365.2425 / 12. |
| Per-mile comparisons | localUnits.js compares recorded revenue including fuel and recognized tolls over measured guest miles, or direct maintenance expenses including tax over matched odometer miles. It excludes shared expenses and repairs. This is a narrower basis than a fully allocated financial statement. Quotes include coverage. |
| Money | search_expenses aggregates price and tax before paging. Refunds reduce totals. trip_summary groups booked amounts separately by status. Check saved metric_period_snapshots and vehicle_period_snapshots for period-specific profit. Never equate booking amounts to profit. |
| Maintenance | vehicle_maintenance reads stored rules and open tasks without reconciling tasks or refreshing providers. fleet_operations uses the Business Metrics expense classifier. |
| Operations | Idle means eligible and in service without a current reservation, ongoing trip or open rental blocker. Airport pickup and return counts use Business Metrics location matching separately. getOccupancyTrend counts booked vehicle-days over eligible vehicle-days. Dates are Chicago calendar dates. |
| Forecast and downtime | The forecast tool reads the latest saved operations_forecast_snapshots daily report. No forecast generation or external import occurs. Historical service outages require dated evidence. Idle days, task duration and a default zero in Business Metrics cannot establish downtime. |
| Trips and guests | search_trips checks both reservation and internal trip references. Actual return times differ from scheduled times. search_guest_messages provides counts and excerpts. trip_telemetry distinguishes imported events, sampled telemetry and coverage limitations. |

## Investigation flow

The previous fleet mileage lookup limited the candidate set to two and combined records before calculating a single result. It could choose inappropriate observations or clamp a contradictory residual to zero. The previous execution loop treated a plan as an answer, compared exact argument strings, and appended lookup errors to replies. The UI recycled three pairs of prose without discovery context. These findings come from code inspection. The original ten production statements were unavailable for replay.

Common onboarding, mileage and ranking questions can complete in one local report without an external model invocation. Other questions use the same tools through the bounded model loop. A configured key remains required by the general question handler. Fleet mileage is capped at 500 vehicles and 20,000 selected trips. Oversized scopes fail explicitly.

business_catalog lists visible tables and views, application definitions and units. database_schema provides column types, nullability and constraints including foreign keys for named relations. database_query plans the exact paginated wrapper with PostgreSQL EXPLAIN before requesting rows. The extended protocol, read-only transaction and ten-second statement timeout remain in place. A page contains at most 100 records. A plan validates the query structure and cannot guarantee a successful execution.

A schema error triggers inspection of up to two referenced relations within the read budget. Duplicate suppression uses exact request keys and normalized failed SQL fingerprints. It catches common literal, case, pagination and whitespace changes. It cannot prove arbitrary SQL equivalence. The panel passes bounded filters, identity hints, successful lookup descriptions, schema discoveries and failed fingerprints back on follow-up. Refresh facts before relying on them. A failed lookup never proves absence.

The loop allows ten tool rounds plus a final synthesis, at most twelve dispatched calls including recovery, a 120-second provider abort signal and 2,200 output tokens per model call. Evidence size and reported cumulative input tokens trigger early synthesis. The token and elapsed-time checks operate at round boundaries. A database statement already running has its own timeout. Plan-only answers get up to two continuations. Provider failures retain supported partial results when possible.

Only successful records cited in the answer appear under **Supporting records**. Schema discovery and errors stay out of that list. Citation checks enforce source identity. They do not independently establish every natural-language claim.

## Diagnostics and verification

Read investigations log correlation ID, first completed provider response time or local answer latency, total latency, model rounds, calls, successes, failures, duplicate suppression, schema recovery, token counts, termination, budget status and evidence counts. This endpoint does not stream. Failed reads log tool, SQLSTATE and position when available without credentials, full queries or row contents. Set AI_INPUT_USD_PER_MILLION and AI_OUTPUT_USD_PER_MILLION to the deployed model's rates for approximate costs. Without rates, model cost is unknown. Local answers consume zero model tokens. Caching discounts and provider-specific pricing are outside the estimate.

Run the following from the repository root.

~~~powershell
node --test server/test/ai*.test.js server/test/businessQuestions.test.js
node_modules\.bin\eslint.cmd src/components/BusinessQuestions.tsx
node_modules\.bin\tsc.cmd --noEmit -p tsconfig.app.json
~~~

The PostgreSQL fixture in aiInvestigation.test.js uses the repository schema and synthetic vehicles. Make @electric-sql/pglite available in the test environment to enable it. It skips if the optional package is absent. The model tests use simulated Responses API output. No production database or provider key is required for this suite.

Deploy the Business Metrics exports for classifyExpense and isAirportLocationText with these changes. The new reports depend on those existing calculations. No database migration is required.
