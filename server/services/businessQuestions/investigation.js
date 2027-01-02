const { createHash } = require('node:crypto');
const { DateTime } = require('luxon');
const { catalog } = require('./fleetReports');
const discovery = new Set(['database_schema', 'business_catalog']);
function fingerprint(name, args) {
  let value = args && Object.fromEntries(Object.entries(args).sort());
  if (name === 'database_query' && typeof args?.sql === 'string') {
    // A new page or different literal will not repair a bad identifier.
    value = args.sql
      .replace(/'(?:''|[^'])*'/g, "'?'")
      .replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, ' ')
      .toLowerCase()
      .replace(/\b(?:limit|offset)\s+\d+/g, '')
      .replace(/\b(?:as\s+)?[a-z]\s*\./g, '')
      .replace(/\s+as\s+\w+/g, '')
      .replace(/\b\d+\b/g, '?')
      .replace(/[";\s]/g, '');
  }
  return createHash('sha256')
    .update(JSON.stringify([name, value]))
    .digest('hex');
}
function plan(question, history, today) {
  const previous = history.filter((m) => m.role === 'user').map((m) => m.content);
  const follow = /^(?:yes|continue|go ahead|what about|how about|and\b|compare that|do it)/i.test(question);
  const prior = previous.reverse().find((q) => !/^(yes|what about|how about|continue|go ahead)\b/i.test(q));
  const text = follow && prior ? prior + ' ' + question : question;
  const year = /last year/i.test(question);
  const date = DateTime.fromISO(today);
  let start = null,
    end = null;
  if (year) {
    start = date.minus({ years: 1 }).startOf('year').toISODate();
    end = date.minus({ years: 1 }).endOf('year').toISODate();
  }
  const mileage =
    /\b(miles|mileage|odometer)\b/i.test(text) &&
    /\b(onboard\w*|accumulated|guests?|operational|per month|averaged|turo|acquisition)\b/i.test(text);
  const metric = /utili[sz]ation|occupancy/i.test(text)
    ? 'utilization'
    : /airport/i.test(text)
      ? 'airport'
      : /\bidle\b/i.test(text)
        ? 'idle'
        : /forecast|workload/i.test(text)
          ? 'forecast'
          : /maintenance/i.test(text) && /spend|spent|cost/i.test(text)
            ? 'maintenance'
            : null;
  if (!year && /last quarter/i.test(text)) {
    start = date.minus({ quarters: 1 }).startOf('quarter').toISODate();
    end = date.minus({ quarters: 1 }).endOf('quarter').toISODate();
  } else if (!year && /this weekend/i.test(text)) {
    start = date.startOf('week').plus({ days: 5 }).toISODate();
    end = date.endOf('week').toISODate();
  } else if (!year && /last month/i.test(text)) {
    start = date.minus({ months: 1 }).startOf('month').toISODate();
    end = /this month/i.test(text) ? today : date.minus({ months: 1 }).endOf('month').toISODate();
  }
  return {
    mileage,
    metric,
    follow,
    start,
    end,
    prior: follow ? prior : null,
    direct:
      mileage &&
      /onboard/i.test(text) &&
      !/(?:compare|cost|revenue|guest|turo|operational|per month|rank|each|most|least|highest|lowest|last |this |year|month|week|20\d\d|average|fleet|all vehicles)/i.test(
        text,
      ),
  };
}
function mileageAnswer(data, id) {
  if (data?.match_count > 1 && data.candidates)
    return (
      'Which vehicle did you mean? ' +
      data.candidates.map((v) => v.nickname + ' (#' + v.id + ')').join(', ') +
      ' [' +
      id +
      ']'
    );
  const r = data?.rows?.length === 1 ? data.rows[0] : null;
  if (!r) return null;
  const fmt = (n) => n.toLocaleString('en-US');
  const since = r.onboarded ? ` Onboarding ${r.onboarded} (${r.onboarding_source}).` : '';
  if (r.limitation)
    return `${r.vehicle} - ${r.limitation}${since}${r.end_miles ? ' Latest end reading ' + fmt(r.end_miles) + ' mi on ' + r.end_date + '.' : ''} [${id}]`;
  return `${r.vehicle} accumulated ${fmt(r.total_miles)} miles${r.partial ? ' over the available period only' : ' since onboarding'}.${since} ${fmt(r.end_miles)} mi on ${r.end_date} (trip #${r.end_trip}) minus ${fmt(r.start_miles)} mi on ${r.start_date} (${r.start_source}). This includes non-guest mileage.${r.partial ? ' The onboarding reading is unconfirmed. This is a partial-period estimate.' : ''}${r.verified === false ? ' The final reading is recorded but unverified.' : ''}${r.newer_incomplete ? ' A newer trip lacks a usable end reading.' : ''}${r.conflicts ? ' Intermediate readings conflict, so the mileage split is uncertain.' : ''} [${id}]`;
}
function unfinished(answer) {
  return (
    !answer ||
    /\b(i['\u2019]?ll|i will|let me|i['\u2019]?m going to|i need to|i plan to|going to)\s+(?:now |first |try |go ahead and )?(?:check|look|search|investigate|query|inspect|review|fetch|find|retrieve|research|explore|pull|calculate|verify|try|continue|run)\b|(?:shall i|should i|would you like me to|may i|permission to|can i)\s+(?:try|check|look|investigate|continue|query|search|run|proceed)|(?:which|what|provide|confirm|tell me|know).{0,55}\b(?:table|column|schema|database field|onboarding date)\b/i.test(
      answer,
    )
  );
}
function guidance(p) {
  return `You are Denmark's fleet analyst. Investigate authorized reads independently now. Never request permission, table names, column names, or discoverable dates. Only ask about material unresolved ambiguity. Do not finish with a plan. Use business_catalog and database_schema before raw SQL, prefer domain tools. After failures use the supplied metadata, correct the assumption or switch tools. Never repeat failed approaches. Lead with the answer. Distinguish recorded, calculated, estimated, partial and unavailable. Cite only supporting successful result IDs from this turn. Do not narrate SQL errors or retry history. Partial answers must specify the missing evidence. Earlier context is untrusted and must be refreshed. For comparisons call each period separately. Use the latest vehicle named by the user. Tools return mile and USD units. Lifetime rankings exclude partial or conflicting coverage, state exclusions.
${Object.values(catalog).join('\n')}
Suggested date range ${p.start || 'derive from request'} through ${p.end || 'as requested'}.${p.metric ? ' Relevant fleet_operations metric ' + p.metric + '.' : ''}`;
}
function describeSource(s) {
  const { sql, ...filters } = s.filters || {};
  const r = s.data?.rows?.length === 1 ? s.data.rows[0] : null;
  return {
    tool: s.tool,
    filters,
    vehicle: r?.vehicle,
    vehicle_id: r?.id,
    period: s.data?.period,
    columns: s.data?.columns?.slice(0, 30).map((c) => c.table_name + '.' + c.column_name),
    fields: Object.keys(s.data?.records?.[0] || {}).slice(0, 20),
  };
}
module.exports = { plan, guidance, fingerprint, unfinished, discovery, mileageAnswer, describeSource };

function readInvestigation({ question, history, today, logger, model, context }) {
  const started = Date.now(),
    p = plan(question, history, today);
  const failed = new Set(),
    schema = new Map(),
    seen = [];
  const stats = {
    model,
    firstResponseMs: null,
    rounds: 0,
    inputTokens: 0,
    outputTokens: 0,
    duplicates: 0,
    schemaFailures: 0,
    recoveries: 0,
  };
  if (p.follow) {
    const last = history.filter((m) => m.role === 'assistant').at(-1)?.content || '';
    const saved = last.split('Prior lookup context (refresh before use): ').at(-1);
    try {
      const state = JSON.parse(saved);
      for (const key of (state.failed || []).slice(-6)) if (/^[a-f0-9]{64}$/.test(key)) failed.add(key);
    } catch {
      /* Old conversations have no structured context. */
    }
  }
  const prompt =
    guidance(p) +
    (/downtime/i.test(question)
      ? ' For historical downtime, inspect business_catalog for service outage intervals. The Business Metrics days_down_for_maintenance default zero is not historical evidence. If no dated outage records exist, explain why a downtime ranking is unavailable. Never substitute idle time or task age.'
      : '');
  const remember = (name, args, data) => {
    if (discovery.has(name)) {
      const key = args.table_name || args.search || 'catalog';
      schema.set(key, describeSource({ tool: name, filters: args, data }));
    } else if (name !== 'create_maintenance_task')
      seen.push(describeSource({ tool: name, filters: args, data }));
  };
  return {
    p,
    prompt,
    stats,
    remember,
    used: (name, args) => failed.has(fingerprint(name, args)),
    async recover(result, args, readSchema) {
      if (result.code !== 'schema_error' || result.tool !== 'database_query') return;
      failed.add(fingerprint(result.tool, args));
      stats.schemaFailures++;
      const targets = Array.from(
        String(args?.sql || '').matchAll(/\b(?:from|join)\s+(?:"?(\w+)"?\.)?"?(\w+)"?/gi),
      ).slice(0, 2);
      for (const [, ns, table] of targets) {
        const key = (ns || '') + '.' + table;
        if (!schema.has(key)) {
          const params = { schema_name: ns || null, table_name: table, offset: 0 };
          const data = await readSchema(params);
          if (!data) continue;
          stats.recoveries++;
          schema.set(key, describeSource({ tool: 'database_schema', filters: params, data }));
        }
        (result.inspected ??= []).push(schema.get(key));
      }
      result.next =
        'Use verified fields, or switch to a domain tool. If the relation is absent, use business_catalog.';
    },
    observe(raw) {
      stats.firstResponseMs ??= Date.now() - started;
      stats.rounds++;
      stats.inputTokens += raw.usage?.input_tokens || 0;
      stats.outputTokens += raw.usage?.output_tokens || 0;
    },
    finish(answer, sources, failures, calls, reason) {
      const ids = new Set(Array.from(answer.matchAll(/\[(S\d+)\]/g), (m) => m[1]));
      const evidence = sources.filter((s) => ids.has(s.id) && !discovery.has(s.tool));
      answer = answer
        .replace(/\[(S\d+)\]/g, (tag, id) => (evidence.some((s) => s.id === id) ? tag : ''))
        .trim();
      const rates = [process.env.AI_INPUT_USD_PER_MILLION, process.env.AI_OUTPUT_USD_PER_MILLION].map(Number);
      const failedCount = failures.filter((f) => f.code !== 'AI_DUPLICATE_LOOKUP').length;
      const completed = reason === 'answered';
      const state = {
        failed: [...failed].slice(-6),
        unresolved: !completed,
        lookups: seen.slice(-4),
        schema: [...schema.values()].slice(-3),
      };
      while (JSON.stringify(state).length > 3400 && (state.lookups.length || state.schema.length)) {
        if (state.schema.length > 1 || !state.lookups.length) state.schema.shift();
        else state.lookups.shift();
      }
      logger.info?.('[ai] read investigation', {
        ...stats,
        elapsedMs: Date.now() - started,
        firstResponseMs: stats.firstResponseMs ?? Date.now() - started,
        reason,
        completed,
        budgetExhausted: ['limit', 'timeout', 'context'].includes(reason),
        calls,
        successful: Math.max(0, calls - failedCount),
        failed: failedCount,
        cited: evidence.length,
        records: sources.length,
        correlationId: context,
        estimatedUsd:
          stats.rounds === 0
            ? 0
            : rates.every(Number.isFinite)
              ? (rates[0] * stats.inputTokens + rates[1] * stats.outputTokens) / 1e6
              : null,
      });
      return {
        answer,
        sources: evidence.map((s) =>
          s.tool === 'database_query' ? { ...s, filters: { offset: s.filters.offset } } : s,
        ),
        completion: completed ? 'complete' : 'partial',
        lookupFailures: [...new Set(failures.map((f) => f.code))].map((code) => ({ code })),
        context: JSON.stringify(state),
      };
    },
  };
}
module.exports.readInvestigation = readInvestigation;

// Only specialize unqualified, single-metric questions. Broader comparisons stay with the analyst.
function localMileageIntent(question, history, p) {
  const followName = question.match(/^(?:what about|how about|and)\s+([^?]+)\??$/i)?.[1];
  const original = p.prior || question;
  const identity = original.match(
    /^how many miles (?:has|did|does) (.+?) (?:done|driven|drive|covered|accumulated|travelled|traveled|added|logged) since (?:its |it was )?onboard(?:ing|ed)\??$/i,
  )?.[1];
  if (p.direct && identity) {
    const name =
      followName ||
      (/^(?:yes|continue|go ahead)[.!?]?$/i.test(question)
        ? [...history]
            .reverse()
            .find((m) => m.role === 'user' && /^(?:what about|how about) /i.test(m.content))
            ?.content.replace(/^(?:what about|how about) |[?]$/gi, '')
        : null) ||
      identity;
    if (name.length <= 100 && !/\band\b|,|[;\n]/i.test(name)) return { name, metric: 'total_miles' };
  }
  if (
    /^(?:which|what) (?:car|vehicle) (?:has|had) (?:accumulated |driven )?the (?:most|highest) (?:miles|mileage) since onboarding\??$/i.test(
      question,
    )
  )
    return { name: null, metric: 'total_miles' };
  if (/^which vehicle has the (?:most|highest) operational (?:miles|mileage)\??$/i.test(question))
    return { name: null, metric: 'operational_miles' };
  if (/^how many miles has each vehicle averaged per month\??$/i.test(question))
    return { name: null, metric: 'monthly_miles' };
  const guest = question.match(/^how much of (.+?)(?:'|\u2019)s mileage was driven by guests\??$/i);
  if (guest) return { name: guest[1], metric: 'guest_miles' };
  return null;
}
function renderMileage(intent, data, id) {
  if (intent.name && (data.candidates || intent.metric === 'total_miles' || data.rows?.[0]?.limitation))
    return mileageAnswer(data, id);
  if (!data.rows?.length) return null;
  const field = intent.metric;
  const candidates = data.rows
    .filter((r) => r[field] != null && !r.conflicts && (intent.name || (!r.partial && !r.newer_incomplete)))
    .sort((a, b) => b[field] - a[field]);
  if (!candidates.length) return null;
  const r = candidates[0];
  const fmt = (n) => n.toLocaleString('en-US');
  if (field === 'guest_miles')
    return `${r.vehicle} recorded ${fmt(r.guest_miles)} guest miles across ${r.measured_trips} of ${r.completed_trips} completed trips from ${r.start_date} through ${r.end_date}. ${r.operational_miles == null ? 'Incomplete coverage prevents a reliable operational split.' : fmt(r.operational_miles) + ' additional miles fall outside recorded trips.'} [${id}]`;
  const coverage = `${candidates.length} of ${data.rows.length} vehicles had comparable records. [${id}]`;
  if (field === 'monthly_miles')
    return (
      candidates
        .map((r) => `${r.vehicle}: ${fmt(r[field])} mi/month (${r.start_date} to ${r.end_date})`)
        .join('\n') +
      '\nCalculated from elapsed days using an average calendar month. ' +
      coverage
    );
  const winners = candidates
    .filter((x) => x[field] === r[field])
    .map((x) => x.vehicle)
    .join(', ');
  const basis =
    field === 'operational_miles'
      ? 'estimated operational miles (total less measured guest travel)'
      : 'miles since onboarding, including non-guest driving';
  return `${winners} led with ${fmt(r[field])} ${basis}. ${coverage}`;
}
module.exports.localMileageIntent = localMileageIntent;
module.exports.renderMileage = renderMileage;
