const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('both providers detect starts and returns through the dedicated trip handlers', () => {
  for (const path of ['../services/dimo/collectDimoSnapshot', '../services/bouncie/collectBouncieSnapshot']) {
    const source = fs.readFileSync(require.resolve(path), 'utf8');
    assert.match(source, /maybeAutoStartReadyTripFromTelemetry\(/);
    assert.doesNotMatch(source, /transitionTripStage/);
    assert.match(source, /maybeAutoAdvanceTurnaroundTripFromTelemetry\(/);
  }
  const { tripStageAutomations } = require('../config/tripAutomationRules.json');
  assert.deepEqual(tripStageAutomations.filter(rule => rule.enabled !== false)
    .map(rule => [rule.fromStage, rule.toStage]), [['in_progress', 'check_in']]);
});
