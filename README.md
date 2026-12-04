# Denmark

Denmark is an operations console for a small Turo-centered vehicle fleet. It brings trips, messages, vehicle telemetry, maintenance, tolls, expenses, calendar sync, and sourcing work into one dispatch board.

The daily question it tries to answer is:

```text
What matters right now?
```

Denmark supports daily host operations and managed tenant deployments. Initial deployment, identity-provider setup, and some integration credentials still require a technical operator.

## What Denmark Does

| Area | Capabilities and limits |
| --- | --- |
| Dispatch and guest messages | Prioritize pickups, returns, and closeouts. Ingest Turo email over IMAP and events from the Android notification bridge. Review grouped unread messages, booking context, reimbursements, and operational notices. Draft replies manually, from a template, or with configured AI and approved examples. Operators review drafts and send them through Turo. |
| Fleet Snapshot and Fleet Map | Review availability, last known locations, telemetry freshness, named geofences, recent location heatmaps, and supported return estimates. Selecting a vehicle on an active trip opens its latest recorded activity. Use the dated activity selector, Previous and Next, or Full trip to review loaded paths. The fleet map loads up to the latest 5,000 GPS snapshots. Coverage depends on stored telemetry attributed to the trip. |
| Trip Ledger and telemetry | Review income, expenses, tolls, reimbursements, odometer readings, and GPS paths. Inspect saved snapshots and signals and export trip telemetry. DIMO incident imports and automatic collision notices depend on provider permissions and coverage. Manual odometer corrections remain authoritative. [Telemetry review](docs/trip-telemetry-review.md) |
| Maintenance and readiness | Track rules, to-dos, availability windows, inspection exports, and maintenance history. Tasks can come from operator input, guest issues, and diagnostic signals. Tracker-only vehicles can be excluded from owned-fleet workflows. [Fleet ownership](docs/fleet-ownership.md) |
| Expenses, banking, and tolls | Review expenses, refunds, and reimbursements. Configured Plaid and Mercury integrations supply banking data for review and reconciliation. Toll audits include trip matching and closeout checks that account for custody windows and settlement. [Toll matching](docs/toll-trip-matching.md) |
| Metrics | Review utilization, monthly profit/loss comparisons, vehicle profitability, capital recovery, admin labor, and off-trip mileage. **Revenue vs. Total Spend** includes a Daily Spend Gap chart with visible-range high and low dollar markers and a payoff outlook based on recent net pace. Saved reports can be pending or stale, and estimates depend on recorded revenue and expenses. [Saved metrics](docs/saved-metrics.md) |
| Integrations and alerts | Google Calendar sync, Bouncie and DIMO telemetry, Twilio SMS, and MQTT physical alerts depend on configuration. Marketplace intake uses a browser extension. AI business questions and telemetry review use configured OpenAI access and cite retrieved records within lookup limits. [Physical alerts](docs/PHYSICAL_ALERT_DEVICES.md), [Marketplace utility](FBMarketplaceUtil/README.md), [Business questions](docs/BUSINESS_QUESTIONS.md) |
| Website and public availability | Serve availability for eligible public listings through a public feed. The bundled Fresh Coast Garage site runs as a separate Compose service and uses the feed. Public hosting requires its own reverse proxy, TLS, and DNS setup. [Fresh Coast Garage deployment](freshcoastgarage-deploy.md) |
| Tenant administration | Settings includes a Setup Checklist, Users & Access with email invites and roles, IMAP connection testing, and integration switches. Database administrators can create and download backups, stage and validate restores, and use scheduled or on-demand saved backups. The saved-backup job retains one server-side copy. [Saved backups](docs/weekly-database-backups.md) |

## Architecture

- React and Vite frontend with Leaflet maps
- Node.js and Express API backed by PostgreSQL
- Docker Compose deployment with Denmark, Postgres, Mosquitto, and a separate Fresh Coast Garage service
- OIDC-backed sessions for managed tenants and an authentication bypass for trusted local development
- Tenant settings in `app_settings` and deployment/runtime secrets in `.env`

Important directories:

- `src/` - React app and operator panels
- `server/routes/` - API routes
- `server/services/` - integrations, telemetry, scheduler, maintenance, metrics, and sync logic
- `setup/` - install, bootstrap, verify, restore tooling
- `FBMarketplaceUtil/` - browser extension utility for marketplace intake
- `freshcoastgarage/` - public Fresh Coast Garage site
- `docs/` - operator, deployment, and beta-readiness documentation

## Documentation

Use these documents by role:

- [Installation](docs/INSTALLATION.md) - deploy a managed tenant pod and keep it updated.
- [Initial Configuration](docs/INITIAL_CONFIGURATION.md) - first-run tenant setup, auth, vehicles, locations, integrations, alerts, and backup.
- [Usage Guide](docs/USAGE.md) - day-to-day operator workflow.
- [Beta Readiness Review](docs/BETA_READINESS.md) - current gaps before handing this to less technical users.
- [GHCR Deployment Notes](DEPLOY.md) - container publishing and image pull details.
- [Marketplace Utility](FBMarketplaceUtil/README.md) - browser extension setup.

## Quick Managed-Pod Install

On the tenant VM:

```bash
git clone https://github.com/thefirebuilds/denmark.git
cd denmark
cp .env.example .env
# edit .env with production secrets
bash setup/install.sh
```

Then open the tenant URL, sign in, and complete [Initial Configuration](docs/INITIAL_CONFIGURATION.md).

## Local Development

Local development uses the same backend and frontend, but usually runs with auth disabled:

```bash
cp .env.example .env
npm install
cd server && npm install && cd ..
psql -U postgres -d postgres -f server/db/schema.sql
cd server && npm run dev
```

In another terminal:

```bash
npm run dev
```

Default local URLs:

- Frontend: `http://localhost:5173`
- Backend: `http://localhost:5000`

For a full local setup, see [Installation](docs/INSTALLATION.md).

## Gaps Before Low-Touch Beta

- **First deployment and sign-in.** The in-app checklist starts after the tenant is deployed and an owner can sign in. VM provisioning, HTTPS, OAuth redirects, initial owner setup, and some provider credentials still need operator setup.
- **Optional integrations.** Settings exposes switches and connection checks for supported integrations. Test-tenant defaults, consistent health and empty states, and provider reconnect guidance still need validation across integrations.
- **Recovery.** A saved backup validates the archive catalog. Off-host retention and a full restore drill with source-versus-restored row counts remain operator tasks.
- **Operational reliability.** Validate calendar deduplication and cleanup, recurring alerts and read-state behavior, and scheduled report and telemetry workloads on representative tenant deployments.

See the [Beta Readiness Review](docs/BETA_READINESS.md) for acceptance checks.

## Contact

The Denmark community loop is on Discord:

```text
https://discord.gg/qBnMQm3X
```

The most useful beta feedback is specific: what was confusing, what broke, what saved time, and what made the app feel trustworthy or not trustworthy.
