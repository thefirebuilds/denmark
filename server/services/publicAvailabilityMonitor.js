const pool = require('../db');
const { getPublicAvailability } = require('./publicAvailability');

const STATUS_KEY = 'website.publicAvailabilityHealth';
let pendingCheck;

function getPublicFeedUrl(env = process.env) {
  try {
    if (env.PUBLIC_AVAILABILITY_READ_URL) {
      const url = new URL(env.PUBLIC_AVAILABILITY_READ_URL);
      return ['http:', 'https:'].includes(url.protocol) ? url : null;
    }
    const ingest = new URL(env.PUBLIC_AVAILABILITY_INGEST_URL);
    if (['http:', 'https:'].includes(ingest.protocol) && ingest.pathname.endsWith('/vehicle-availability-ingest.php')) {
      return new URL('availability.php', ingest);
    }
  } catch {
    // A deployment can run without a public website.
  }
  return null;
}

function indexVehicles(vehicles) {
  if (!Array.isArray(vehicles)) throw new Error('Availability feed has no vehicle list');
  const indexed = new Map();
  for (const vehicle of vehicles) {
    const id = String(vehicle?.turoVehicleId ?? '').trim();
    if (!id || !vehicle.status || indexed.has(id) ||
      !Array.isArray(vehicle.availableDates) || !Array.isArray(vehicle.unavailableDates)) {
      throw new Error('Availability feed contains an invalid vehicle');
    }
    const dates = new Map([
      ...vehicle.availableDates.map(date => [date, true]),
      ...vehicle.unavailableDates.map(date => [date, false]),
    ]);
    indexed.set(id, { vehicle, dates });
  }
  return indexed;
}

function describeAvailabilityDifferences(liveVehicles, publishedVehicles) {
  const live = indexVehicles(liveVehicles);
  const published = indexVehicles(publishedVehicles);
  const mismatches = [];
  for (const [id, expected] of live) {
    const current = published.get(id);
    const today = [...expected.dates.keys()].sort()[0];
    const publishedEnd = current && [...current.dates.keys()].sort().at(-1);
    const expectedVehicle = expected.vehicle;
    const vehicle = expectedVehicle.nickname || expectedVehicle.displayName || id;
    if (!current) {
      mismatches.push({ vehicle, field: 'missing_from_website' });
      continue;
    }
    for (const field of ['status', 'nextBookedDateTime']) {
      const denmark = expectedVehicle[field] || null;
      const website = current.vehicle[field] || null;
      if (denmark !== website) mismatches.push({ vehicle, field, denmark, website });
    }
    for (const date of [...expected.dates.keys()].sort()) {
      const denmark = expected.dates.get(date);
      const website = current.dates.get(date) ?? null;
      if ((date <= publishedEnd || date === today) && denmark !== website) {
        mismatches.push({ vehicle, field: 'date', date, denmark, website });
      }
    }
  }
  for (const [id, { vehicle }] of published) {
    if (!live.has(id)) {
      mismatches.push({
        vehicle: vehicle.nickname || vehicle.displayName || id,
        field: 'only_on_website',
      });
    }
  }
  return mismatches;
}

function compareAvailability(liveVehicles, publishedVehicles) {
  return [...new Set(describeAvailabilityDifferences(liveVehicles, publishedVehicles).map(({ vehicle }) => vehicle))];
}

async function readMonitorStatus(db = pool) {
  if (!getPublicFeedUrl()) return null;
  const { rows } = await db.query('SELECT value FROM app_settings WHERE key = $1', [STATUS_KEY]);
  return rows[0]?.value || null;
}

async function readPublishedAvailability(url) {
  const response = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Website feed returned HTTP ${response.status}`);
  const data = await response.json();
  if (data?.ok === false) throw new Error('Website feed reported an error');
  return data?.payload ?? data;
}

async function runCheck(url, repair) {
  const checkedAt = new Date().toISOString();
  const expected = await getPublicAvailability();
  let result;
  try {
    const published = await readPublishedAvailability(url);
    const differences = describeAvailabilityDifferences(expected, published?.vehicles);
    const vehicles = [...new Set(differences.map(({ vehicle }) => vehicle))];
    const timestamp = Date.parse(published?.updatedAt);
    result = {
      status: vehicles.length ? 'out_of_sync' : 'in_sync',
      checkedAt,
      publishedAt: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null,
      vehicles,
      differences,
    };
  } catch {
    result = { status: 'unavailable', checkedAt, vehicles: [] };
  }
  // Time alone can change availability between trip edits. Verify once before alerting.
  if (result.status === 'out_of_sync' && repair) {
    const pushed = await repair('website availability mismatch');
    if (pushed) return runCheck(url);
  }
  if (result.status !== 'in_sync') result.firstDetectedAt = checkedAt;

  const { rows } = await pool.query(`INSERT INTO app_settings (key, value, updated_at)
    VALUES ($1, $2::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET
      value = CASE WHEN EXCLUDED.value->>'status' <> 'in_sync'
        THEN EXCLUDED.value || jsonb_build_object('firstDetectedAt', COALESCE(
          app_settings.value->>'firstDetectedAt', EXCLUDED.value->>'checkedAt'))
        ELSE EXCLUDED.value END,
      updated_at = NOW()
    WHERE app_settings.value->>'checkedAt' <= EXCLUDED.value->>'checkedAt'
    RETURNING value`, [STATUS_KEY, JSON.stringify(result)]);
  return rows[0]?.value || null;
}

async function checkPublicAvailability({ afterPush = false, repair } = {}) {
  const url = getPublicFeedUrl();
  if (!url) return null;
  if (pendingCheck) {
    if (!afterPush) return pendingCheck;
    await pendingCheck.catch(() => null);
    return checkPublicAvailability();
  }
  pendingCheck = runCheck(url, repair).finally(() => { pendingCheck = null; });
  return pendingCheck;
}

module.exports = { checkPublicAvailability, compareAvailability, getPublicFeedUrl, readMonitorStatus };
