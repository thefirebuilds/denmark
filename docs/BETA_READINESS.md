# Beta Readiness Review

This review assumes Denmark is offered as a fully managed tenant pod, not as a self-hosted open-source project that customers debug themselves.

## Executive Read

Denmark is close to useful beta, but not yet low-touch beta.

The [README feature inventory](../README.md#what-denmark-does) describes what ships. The remaining beta risk is setup complexity, uneven integration health reporting, and recovery validation.

## 1. Deployment And Standup

### What Is In Good Shape

- Docker Compose can run app + Postgres.
- `setup/install.sh` starts Postgres, waits for readiness, bootstraps, verifies, and only starts the app after success.
- `setup/bootstrap-db.js` and `setup/verify-db-bootstrap.js` support fresh database standup.
- GHCR image publishing exists.
- `.env.example` is fairly comprehensive.
- Backup/restore can move tenant data through Postgres custom dumps.

### Gaps

- `.env` still carries too many tenant-facing integration settings.
- The in-app Setup Checklist requires a running tenant and a signed-in owner. VM provisioning and initial identity-provider setup still happen outside the app.
- `DEPLOY.md`, README, and settings UI have overlapping instructions.
- Some deployment settings are truly runtime secrets, while others are business preferences and should be editable in Settings.
- Reverse proxy and Google OAuth redirect setup still require operator knowledge.

### Highest-Leverage Fixes

- Validate the existing Setup Checklist on a fresh tenant and verify that each status points operators to the right next action.
- Review which settings can move from `.env` where practical:
  - Bouncie credentials/reconnect
  - DIMO credentials/share target
  - Google Calendar sync enablement and reconnect status already partly exists; continue polishing
  - public availability push target/secrets
  - parking economics defaults
  - OpenAI FMV model/market label if used
- Keep these in `.env`:
  - database connection
  - session secret
  - token encryption key
  - initial owner emails
  - provider client secrets until a secure secret store is added

## 2. New User Setup

### Current Path

1. Managed operator deploys tenant.
2. `.env` contains `AUTH_OWNER_EMAILS`.
3. User signs in through Google/OIDC.
4. App records the authenticated user.
5. The owner follows **Settings > Setup Checklist**, configures the fleet and integrations, and uses **Users & Access** to invite additional users by email and assign roles.

### Gaps

- Verify the invite claim and role permissions with representative owner, operator, viewer, and family users.
- Verify that test tenants can keep optional background jobs and outbound integrations disabled throughout setup.
- Owner must understand Google Cloud redirect URIs.

### Recommended Beta User Model

For the first beta:

- Managed operator provisions tenant and first owner.
- Owner signs in with Google.
- Owner configures fleet and integrations with the Setup Checklist and invites users from Settings > Users & Access.

## 3. Integrations And Immediate Value

### Best Beta Value

These likely provide the greatest "wow, this saves time" value:

- Turo email ingestion into messages/trips
- Open trip dispatch queue
- Maintenance queue by vehicle availability
- Fleet Snapshot and Fleet Map
- Trip Ledger with odometer/toll/reimbursement context
- Backup/restore
- Google Calendar sync if dedupe/removal is reliable
- Android bridge only for users willing to set up the phone component

### Should Be Optional At First

- Plaid and Mercury banking
- HCTRA/EZ TAG sync
- Marketplace utility
- OpenAI FMV enrichment
- Public availability export
- Bouncie/DIMO telemetry, unless the user already has those devices/accounts

### Usability Gaps

- Test whether existing integration switches cover the jobs and outbound actions a test tenant needs to disable.
- Make connection, disabled, and failure states consistent across integrations.
- Calendar cleanup/removal needs more confidence before beta because duplicate events damage trust quickly.
- Messages "mark all as read" and recurring alert reappearance should be hardened before beta.
- Maintenance todos should consistently expand to show notes/blockers/status/reassign.
- DIMO/Bouncie telemetry should be framed as advisory when signals are missing or stale.

## 4. Settings Organization

Settings now separates Setup Checklist, Users & Access, Messages & Inbox, Alerts, Integrations, Backup & Restore, and Advanced / Logs. Verify that operators can locate provider settings, understand connection failures, and recover without a runbook for common cases. The [Usage Guide](USAGE.md#settings) lists the current navigation.

## 5. Data And Trust

### Positive

- Empty database bootstrap now exists.
- Restore validation exists.
- Backup summaries expose row counts.
- Scheduled and on-demand saved backups retain one validated archive on the host.
- Trip ledger is gaining audit context.
- Manual odometer edits remain authoritative.

### Gaps

- Backup/restore should compare source summary to restored summary after completion.
- Restore should produce a simple success report:
  - vehicles
  - trips
  - messages
  - telemetry snapshots
  - maintenance tasks
  - settings
- Calendar dedupe should identify tenant-created events by stable metadata and avoid deleting user-created events.
- Integration failures should degrade panels instead of causing startup/loading flapping.

## 6. Beta Acceptance Checklist

Before onboarding a nontechnical beta tenant:

- Fresh pod install succeeds from docs.
- Login works with the tenant domain.
- First-run checklist exists or support has a runbook.
- User can add vehicles without SQL.
- User can configure or skip every major integration from UI.
- App works with no DIMO/Bouncie.
- App works with no Android bridge.
- App works with no Google Calendar.
- Messages/trips can be useful from IMAP alone.
- Backup creates a file and restore verifies row counts.
- Calendar sync can be disabled per tenant.
- SMS alerts can be disabled per tenant.
- Android stale alerts are fully gated by the bridge enabled setting.
- Logs/settings expose enough diagnostics for support.

## Recommended Next Implementation Order

1. Run the fresh-tenant checklist, including sign-in, invitation, role permissions, and IMAP intake.
2. Verify optional integration defaults and improve connection and recovery guidance.
3. Exercise off-host backup retention and verify source-versus-restored counts.
4. Validate calendar dedupe and removal, recurring alert read states, and workload behavior.
5. Improve Marketplace tenant URL packaging and Bouncie/DIMO setup guidance.

## Beta Positioning

Pitch Denmark first as an operator console, not an all-in-one autopilot.

The cleanest beta promise:

```text
Denmark helps a Turo host see trips, messages, fleet readiness, maintenance, and mileage/audit context in one place.
```

Avoid making telemetry, banking, marketplace, or public website export required for first success.
