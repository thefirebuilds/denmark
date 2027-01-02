const { fleetMileage } = require('./fleetReports');
const { classifyExpense } = require('../metrics/businessMetricsService');

// These reports never enter the model's tool registry or conversation history.
function unitReport(question) {
  if (
    !/\b(which|highest|most|rank|compare)\b/i.test(question) ||
    !/\bper mile\b/i.test(question) ||
    /year|month|quarter|week|20\d\d|since (?!onboarding)|last |this /i.test(question)
  )
    return null;
  if (/maintain|maintenance/i.test(question)) return 'maintenance';
  if (/revenue/i.test(question)) return 'revenue';
  return null;
}
async function compareUnits(client, metric) {
  const { rows } = await fleetMileage(client, { vehicle_name: null, start_date: null, end_date: null }, true);
  const measured = rows.filter((r) => r.total_miles > 0 && !r.partial && !r.conflicts && !r.newer_incomplete);
  const costs = new Map();
  if (metric === 'maintenance') {
    const periods = measured.map((r) => ({ id: r.id, first_day: r.start_date, last_day: r.end_date }));
    const expenses = await client.query(
      `SELECT e.vehicle_id,e.category,e.vendor,e.is_capitalized,
      sum(e.price+coalesce(e.tax,0)) AS amount FROM expenses e
      JOIN jsonb_to_recordset($1::jsonb) AS b(id bigint,first_day date,last_day date)
        ON b.id=e.vehicle_id AND e.date BETWEEN b.first_day AND b.last_day
      WHERE e.expense_scope='direct' GROUP BY 1,2,3,4 LIMIT 10001`,
      [JSON.stringify(periods)],
    );
    if (expenses.rows.length > 10000) throw Error('Expense report too large');
    for (const e of expenses.rows)
      if (classifyExpense(e) === 'maintenance') {
        const key = String(e.vehicle_id);
        costs.set(key, (costs.get(key) || 0) + Math.round(Number(e.amount) * 100));
      }
  }
  const values = [];
  for (const r of measured) {
    const miles = metric === 'maintenance' ? r.total_miles : r.guest_miles;
    const cents =
      metric === 'maintenance'
        ? costs.get(String(r.id))
        : r.revenue_per_mile == null
          ? null
          : Math.round(r.revenue_usd * 100);
    if (!miles || cents == null) continue;
    values.push({
      vehicle: r.vehicle,
      start: r.start_date,
      end: r.end_date,
      miles,
      usd: cents / 100,
      rate: cents / 100 / miles,
    });
  }
  values.sort((a, b) => b.rate - a.rate);
  const basis =
    metric === 'maintenance'
      ? 'Direct maintenance spending including tax per odometer mile, excluding repairs and shared expenses.'
      : 'Trip revenue including fuel and recognized tolls per measured guest mile.';
  const best = values[0];
  const names = values.filter((r) => r.rate === best.rate).map((r) => r.vehicle);
  const answer = best
    ? `${names.join(', ')} led at $${best.rate.toFixed(4)} per mile. ${basis} ${best.vehicle}: $${best.usd.toFixed(2)} / ${best.miles.toLocaleString('en-US')} miles, ${best.start} through ${best.end}. ${values.length} of ${rows.length} vehicles had comparable records. [S1]`
    : 'No vehicle had enough matching financial and mileage records for a reliable comparison.';
  return { answer, data: { values, basis, excluded: rows.length - values.length } };
}
async function localUnits(pool, metric) {
  const client = await pool.connect();
  const started = Date.now();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '10000ms'");
    const { answer, data } = await compareUnits(client, metric);
    await client.query('COMMIT');
    const generatedAt = new Date().toISOString();
    console.info('[ai] local report', {
      metric,
      elapsedMs: Date.now() - started,
      modelCalls: 0,
      estimatedUsd: 0,
      completed: !!data.values.length,
    });
    return {
      answer,
      generatedAt,
      localOnly: true,
      completion: data.values.length ? 'complete' : 'partial',
      sources: data.values.length
        ? [{ id: 'S1', tool: 'unit_report', filters: { metric }, retrievedAt: generatedAt, data }]
        : [],
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
module.exports = { unitReport, localUnits, compareUnits };
