const defaults = require('../../../shared/guestMessageTemplates.json');
const { guestMessageVariables: VARIABLES, interpolateGuestMessage } = require('../../../shared/renderGuestMessage.mjs');

const TEMPLATE_KEY = 'messages.guestTemplates';

function renderGuestMessage(id, trip, templates) {
  return interpolateGuestMessage(templates?.[id] ?? defaults[id], trip);
}

async function loadGuestMessageTemplates(db) {
  const { rows } = await db.query('SELECT value FROM app_settings WHERE key = $1', [TEMPLATE_KEY]);
  return rows[0]?.value || {};
}

async function saveGuestMessageTemplate(db, id, text) {
  if (!Object.hasOwn(defaults, id) || typeof text !== 'string' || !text.trim() || text.length > 6000) {
    throw Object.assign(new Error('Choose a template and enter 1–6,000 characters.'), { statusCode: 400 });
  }
  for (const [, name] of text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)) {
    if (!VARIABLES.includes(name)) {
      throw Object.assign(new Error(`Unknown template variable: ${name}`), { statusCode: 400 });
    }
  }
  await db.query(`INSERT INTO app_settings (key, value, updated_at)
    VALUES ($1, jsonb_build_object($2::text, $3::text), NOW())
    ON CONFLICT (key) DO UPDATE SET value = app_settings.value || EXCLUDED.value, updated_at = NOW()`,
  [TEMPLATE_KEY, id, text]);
}

module.exports = { TEMPLATE_KEY, VARIABLES, defaults, renderGuestMessage, loadGuestMessageTemplates, saveGuestMessageTemplate };
