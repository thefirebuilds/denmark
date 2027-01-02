const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createDataTools } = require('../services/businessQuestions/dataTools');
const { createQuestionAnswerer } = require('../services/businessQuestions/answerQuestion');
const { plan, unfinished, fingerprint } = require('../services/businessQuestions/investigation');
const { summarize } = require('../services/businessQuestions/fleetReports');
let PGlite;
try {
  ({ PGlite } = require('@electric-sql/pglite'));
} catch (e) {
  if (e.code !== 'MODULE_NOT_FOUND') throw e;
}
const call = (name, args) => ({
  type: 'function_call',
  name,
  arguments: JSON.stringify(args),
  call_id: 'test',
});
const text = (answer) => ({ type: 'message', content: [{ type: 'output_text', text: answer }] });
function mock(outputs, execute, log = []) {
  return createQuestionAnswerer({
    apiKey: () => 'fixture',
    execute,
    logger: { warn() {}, info: (_, stats) => log.push(stats) },
    fetchImpl: async () => ({
      ok: outputs.length > 0,
      status: outputs.length ? 200 : 503,
      json: async () => ({ output: [outputs.shift()], usage: { input_tokens: 50, output_tokens: 10 } }),
    }),
  });
}
const mileage = (vehicle_name) => ({ vehicle_name, start_date: null, end_date: null });
const first = 'How many miles has Juneau done since onboarding?';
test('fleet reports on the checked-in PostgreSQL schema', { skip: !PGlite }, async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const schema = fs.readFileSync(require.resolve('../db/schema.sql'), 'utf8');
  for (const name of [
    'vehicles',
    'vehicle_aliases',
    'trips',
    'expenses',
    'maintenance_tasks',
    'vehicle_odometer_history',
    'maintenance_events',
  ]) {
    const i = schema.indexOf('CREATE TABLE public.' + name + ' (');
    assert.ok(i > 0);
    await db.exec(schema.slice(i, schema.indexOf(');', i) + 2));
  }
  await db.exec(`INSERT INTO vehicles(id,vin,nickname,turo_vehicle_id,onboarding_date) VALUES
    (1,'VIN1','Juneau','1','2025-01-01'),(2,'VIN2','Belle','2','2025-01-01'),(3,'VIN3','Other','3',null);
    INSERT INTO vehicle_aliases(vehicle_id,alias) VALUES (1,'J'),(1,'shared'),(2,'shared');
    INSERT INTO trips(id,reservation_id,vehicle_name,turo_vehicle_id,trip_start,trip_end,workflow_stage,starting_odometer,ending_odometer,amount,pickup_location) VALUES
    (11,100,'J',null,'2025-01-01 12:00Z','2025-01-04','complete',10000,10100,120,'IAH'),
    (12,101,'Juneau','1','2025-01-05','2025-01-07','complete',10150,10200,60,'Home'),
    (13,102,'Juneau','1','2025-01-09','2025-01-10','canceled',10200,99999,100,'IAH'),
    (14,103,'Belle','2','2025-01-01 12:00Z','2025-01-05','complete',20000,20300,420,'Home'),
    (15,104,'Other','3','2025-01-01 12:00Z','2025-01-06','complete',null,50000,100,'Home');
    INSERT INTO vehicle_odometer_history(id,vehicle_id,odometer_miles,recorded_at,source) VALUES (1,3,49900,'2025-01-02 18:00','manual');
    INSERT INTO expenses(id,vehicle_id,price,tax,date,category) VALUES (1,1,100,8,'2025-01-01','oil'),(2,2,50,0,'2025-01-02','repair');`);
  const execute = createDataTools({
    pool: {
      connect: async () => ({
        query: (q, p) => (typeof q === 'string' ? db.query(q, p) : db.query(q.text, q.values)),
        release() {},
      }),
    },
  });
  const fleet = await execute('vehicle_mileage', mileage(null));
  assert.equal(fleet.rows.length, 3);
  assert.equal(fleet.rows[0].guest_miles, 150);
  assert.equal(fleet.rows[0].operational_miles, 50);
  assert.equal(fleet.rows[0].revenue_per_mile, undefined);
  const { compareUnits } = require('../services/businessQuestions/localUnits');
  assert.equal((await compareUnits(db, 'revenue')).data.values[0].vehicle, 'Belle');
  assert.equal((await compareUnits(db, 'maintenance')).data.values[0].rate, 0.54);
  assert.equal(fleet.rows[1].total_miles, 300);
  assert.ok(fleet.rows[1].monthly_miles > 0);
  assert.equal(fleet.rows[2].partial, true);
  assert.equal(fleet.rows[2].total_miles, 100);
  assert.equal((await execute('vehicle_mileage', mileage('shared'))).candidates.length, 2);
  const log = [];
  const ask = mock([], execute, log);
  const a = await ask({ question: first });
  assert.match(a.answer, /200 miles.*10,200.*10,000.*non-guest/);
  const b = await ask({
    question: 'What about Belle?',
    history: [
      { role: 'user', content: first },
      { role: 'assistant', content: a.answer },
    ],
  });
  assert.match(b.answer, /Belle accumulated 300/);
  assert.match(
    (await ask({ question: 'Which vehicle has accumulated the most mileage since onboarding?' })).answer,
    /Belle led with 300/,
  );
  assert.match(
    (await ask({ question: 'Which vehicle has the highest operational mileage?' })).answer,
    /Juneau led with 50/,
  );
  assert.match(
    (await ask({ question: 'How many miles has each vehicle averaged per month?' })).answer,
    /mi\/month/,
  );
  assert.match(
    (await ask({ question: "How much of Juneau's mileage was driven by guests?" })).answer,
    /150 guest miles/,
  );
  assert.match(
    (await ask({ question: 'How many miles has shared done since onboarding?' })).answer,
    /Which vehicle/,
  );
  assert.ok(log.every((s) => s.rounds === 0 && s.calls === 1));
  const report = (metric) =>
    execute('fleet_operations', { metric, start_date: '2025-01-01', end_date: '2025-01-31' });
  assert.equal((await report('airport')).deliveries, 1);
  assert.equal((await report('maintenance')).total_usd, 108);
  assert.equal((await report('utilization')).points.length, 1);
  assert.equal((await report('idle')).rows.length, 3);
  assert.ok(
    (
      await execute('database_schema', { table_name: 'trips', schema_name: 'public', offset: 0 })
    ).columns.some((c) => c.column_name === 'ending_odometer' && c.unit === 'miles'),
  );
  await assert.rejects(execute('database_query', { sql: 'SELECT imaginary FROM trips', offset: 0 }), {
    code: '42703',
  });
  assert.equal(
    (await execute('database_query', { sql: 'SELECT count(*)::int AS n FROM trips', offset: 0 })).records[0]
      .n,
    5,
  );
});
test('schema recovery blocks equivalent failed SQL, rejects plans and cites only the successful lookup', async () => {
  const seen = [],
    stats = [];
  const bad = (sql) => call('database_query', { sql, offset: 0 });
  const ask = mock(
    [
      bad('SELECT wrong FROM trips'),
      bad('select wrong from trips LIMIT 20'),
      text("I'll check the schema."),
      bad('SELECT id FROM trips'),
      text('One trip [S1].'),
    ],
    async (name, args) => {
      seen.push(name);
      if (name === 'database_schema') return { columns: [{ table_name: 'trips', column_name: 'id' }] };
      if (args.sql.includes('wrong')) throw Object.assign(Error('sensitive details'), { code: '42703' });
      return { records: [{ id: 12 }] };
    },
    stats,
  );
  const result = await ask({ question: 'Count reservations' });
  assert.equal(result.sources.length, 1);
  assert.doesNotMatch(result.answer, /wrong|error|query|sensitive/);
  assert.equal(stats[0].schemaFailures, 1);
  assert.equal(stats[0].duplicates, 1);
  assert.equal(stats[0].inputTokens, 250);
  assert.deepEqual(seen, ['database_query', 'database_schema', 'database_query']);
});
test('periods, follow-ups, ambiguity and conflicting observations', () => {
  const history = [{ role: 'user', content: first }];
  for (const q of ['yes', 'What about Belle?', 'compare that to last year'])
    assert.ok(plan(q, history, '2027-01-01').mileage);
  assert.equal(plan('maintenance spend last quarter', [], '2027-01-01').start, '2026-10-01');
  assert.equal(plan('airport deliveries this weekend', [], '2027-01-01').end, '2027-01-03');
  assert.equal(
    plan("compare this month's utilization with last month's", [], '2027-01-01').start,
    '2026-12-01',
  );
  assert.ok(unfinished('Which database table contains that value?'));
  assert.ok(unfinished('Should I check?'));
  assert.equal(
    fingerprint('database_query', { sql: 'select a from trips' }),
    fingerprint('database_query', { sql: 'SELECT a FROM trips;' }),
  );
  const trip = {
    trip_start: '2025-01-01T12:00Z',
    ended: '2025-01-02T12:00Z',
    finished: true,
    starting_odometer: 80,
    ending_odometer: 50,
  };
  assert.ok(summarize({}, [trip], []).limitation);
  assert.ok(summarize({}, [{ ...trip, starting_odometer: null }], []).limitation);
});

test('follow-up keeps failed schema fingerprints, refreshes live evidence and rejects fake citations', async () => {
  const calls = [];
  const q = call('database_query', { sql: 'select imaginary from trips', offset: 0 });
  const ask = mock(
    [q, text('Unavailable.'), q, call('list_fleet', {}), text('Four cars [S99].'), text('One car [S1].')],
    async (name) => {
      calls.push(name);
      if (name === 'database_query') throw Object.assign(Error('secret'), { code: '42703' });
      if (name === 'database_schema') return { columns: [{ table_name: 'trips', column_name: 'id' }] };
      return { vehicles: [{ nickname: 'Belle' }] };
    },
  );
  const a = await ask({ question: 'How many vehicles?' });
  const b = await ask({
    question: 'yes',
    history: [
      { role: 'user', content: 'How many vehicles?' },
      { role: 'assistant', content: a.answer + '\nPrior lookup context (refresh before use): ' + a.context },
    ],
  });
  assert.deepEqual(calls, ['database_query', 'database_schema', 'list_fleet']);
  assert.equal(b.answer, 'One car [S1].');
  assert.equal(b.sources.length, 1);
});
test('unavailable downtime history is not transformed into an idle-time ranking', async () => {
  const ask = mock(
    [
      call('business_catalog', { search: 'downtime', offset: 0 }),
      text('Historical service outage dates are unavailable. Idle time does not establish downtime.'),
    ],
    async () => ({ relations: [] }),
  );
  const r = await ask({ question: 'Which vehicle has experienced the most downtime?' });
  assert.match(r.answer, /unavailable/);
  assert.deepEqual(r.sources, []);
});
test('provider interruption preserves safe partial evidence', async () => {
  const ask = mock([call('search_trips', { guest_name: 'Test' })], async () => ({ matched_count: 2 }));
  const r = await ask({ question: 'Find scheduled returns' });
  assert.match(r.answer, /2 matching records/);
  assert.equal(r.completion, 'partial');
  assert.equal(r.sources.length, 1);
});
test('local per-mile comparisons are narrow in scope and separate from model tools', () => {
  const { unitReport } = require('../services/businessQuestions/localUnits');
  assert.equal(unitReport('Which vehicle has cost the most per mile to maintain?'), 'maintenance');
  assert.equal(unitReport('Which vehicle has generated the most revenue per mile?'), 'revenue');
  assert.equal(unitReport('Which vehicle had the most revenue per mile last year?'), null);
  assert.ok(
    !require('../services/businessQuestions/dataTools').definitions.some((t) => t.name === 'unit_report'),
  );
});
