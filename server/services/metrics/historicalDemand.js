const { DateTime } = require("luxon");

const ZONE = "America/Chicago";
const local = ms => DateTime.fromMillis(ms, { zone: ZONE });

function holidayPeriod(date) {
  const holidays = [];
  for (const year of [date.year - 1, date.year, date.year + 1]) {
    const fixed = (month, day) => DateTime.fromObject({ year, month, day }, { zone: ZONE });
    const nth = (month, weekday, occurrence) => {
      const first = fixed(month, 1);
      return first.plus({ days: (weekday - first.weekday + 7) % 7 + 7 * (occurrence - 1) });
    };
    const mayEnd = fixed(5, 31);
    holidays.push(["New Year", fixed(1, 1)], ["Memorial Day", mayEnd.minus({ days: mayEnd.weekday - 1 })],
      ["Independence Day", fixed(7, 4)], ["Labor Day", nth(9, 1, 1)],
      ["Thanksgiving", nth(11, 4, 4)], ["Christmas", fixed(12, 25)]);
  }
  const nearby = holidays.map(([name, day]) => ({ name, offset: Math.round(date.startOf("day").diff(day, "days").days) }))
    .filter(entry => Math.abs(entry.offset) <= 3).sort((a, b) => Math.abs(a.offset) - Math.abs(b.offset))[0];
  return nearby ? `${nearby.name}:${Math.sign(nearby.offset)}` : null;
}

function features(day) {
  const date = local(day.start);
  return { ...day, month: date.month, week: Math.ceil(date.day / 7), holiday: holidayPeriod(date) };
}

const models = {
  weekday: (day, target) => day.weekday === target.weekday,
  recent: (day, target) => day.weekday === target.weekday && day.start >= target.start - 90 * 86400000,
  month: (day, target) => day.weekday === target.weekday && day.month === target.month,
  weekOfMonth: (day, target) => day.weekday === target.weekday && day.week === target.week,
  holiday: (day, target) => Boolean(target.holiday && day.holiday === target.holiday),
};

function cohort(history, target, name) {
  return history.filter(day => models[name](day, target));
}

function average(rows, rate) {
  return rows.reduce((sum, day) => sum + rate(day), 0) / rows.length;
}

// Fit the cohort weights using chronological one-day-ahead errors. Sparse seasonal
// cohorts shrink toward the weekday baseline; zero-event days remain in every pool.
function buildDemandSampler(samples, { observations, exposure }) {
  const history = samples.map(features);
  const exposureKnown = history.some(day => exposure(day) > 0);
  const rate = day => observations(day).length / (exposureKnown ? Math.max(1, exposure(day)) : 1);
  const scores = Object.fromEntries(Object.keys(models).map(name => [name, { error: 0, count: 0 }]));
  for (let i = Math.max(14, history.length - 365); i < history.length; i++) {
    const target = history[i];
    const prior = history.slice(0, i);
    for (const name of Object.keys(models)) {
      const rows = cohort(prior, target, name);
      if (rows.length < 3) continue;
      const score = scores[name];
      score.error += Math.abs(average(rows, rate) - rate(target));
      score.count++;
    }
  }
  const baselineError = scores.weekday.count ? scores.weekday.error / scores.weekday.count : 1;
  const weights = Object.fromEntries(Object.entries(scores).map(([name, score]) => {
    const error = (score.error + 5 * baselineError) / (score.count + 5);
    return [name, 1 / (1 + error / (baselineError || 1))];
  }));
  function forDay(day) {
    const target = features(day);
    const pools = Object.keys(models).map(name => ({ name, rows: cohort(history, target, name) }))
      .filter(pool => pool.rows.length >= 3);
    if (!pools.length && history.length) pools.push({ name: "weekday", rows: history });
    const weighted = pools.map(pool => ({ ...pool, weight: weights[pool.name] * pool.rows.length / (pool.rows.length + 5) }));
    const total = weighted.reduce((sum, pool) => sum + pool.weight, 0);
    return {
      sources: weighted.map(pool => pool.name), holiday: target.holiday,
      rate: total ? weighted.reduce((sum, pool) => sum + pool.weight * average(pool.rows, rate), 0) / total : 0,
      draw(random) {
        let chance = random() * total;
        const pool = weighted.find(candidate => (chance -= candidate.weight) < 0) || weighted.at(-1);
        return pool?.rows[Math.floor(random() * pool.rows.length)];
      },
    };
  }
  return { forDay, scores: Object.fromEntries(Object.entries(scores).map(([name, score]) => [name, {
    days: score.count, mae: score.count ? score.error / score.count : null, weight: weights[name],
  }])) };
}

module.exports = { buildDemandSampler, holidayPeriod };
