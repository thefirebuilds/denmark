const { DateTime } = require("luxon");
const { ZONE, airport, makeEvent, summarizeActuals, defaults } = require("./operationsForecastEngine");
const { allocateExpenseAmount, classifyExpense, isTripCanceledForBusinessMetrics } = require("./businessMetricsService");
const { getExpenseTotal, isTripTollRecovered } = require("./metricHelpers");

const DAY = 86400000;
const MONTH = 365.25 / 12;
const value = x => x == null || x === "" || !Number.isFinite(Number(x)) ? null : Number(x);
const ratio = (a,b) => a != null && b > 0 ? a/b : null;
const dollars = n => n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100;
const sum = values => values.reduce((a,b) => a+b, 0);
const knownSum = values => values.length && values.every(n => n != null) ? sum(values) : null;
const mean = values => ratio(knownSum(values), values.length);
const cap = x => Math.max(0,Math.min(1,x));
const ms = t => t ? new Date(t).getTime() : NaN;
const local = t => DateTime.fromMillis(t,{ zone: ZONE });
const day = t => local(t).toISODate();
const midnight = d => DateTime.fromISO(d,{ zone: ZONE }).startOf("day");
const overlap = (a,b,c,d) => Math.max(0,Math.min(b,d)-Math.max(a,c));
function invalid(condition, message) {
  if (condition) throw Object.assign(new Error(message), { statusCode: 400 });
}
const categories = {
  prep:"Preparation", check:"Check-in / checkout", clean:"Cleaning and detailing", fuel:"Fuel / charging",
  airport:"Airport travel", scheduled:"Scheduled maintenance", repair:"Unscheduled repair",
  communication:"Guest communication", claims:"Claims", recovery:"Roadside / recovery", admin:"Other administration",
};
const activityMap = { prep:"prep", preTrip:"check", returnInspection:"check", interior:"clean", exterior:"clean",
  heavy:"clean", fuel:"fuel", delivery:"airport", retrieval:"airport", admin:"communication" };
const benchmarks = {
  monthly:[25,0,600], perHour:[25,0,100], roi:[15,0,0.4], maintenancePerK:[10,250,0],
  maintenanceShare:[10,0.2,0], interventions:[10,3,0], monthlyHours:[5,20,0],
};
const defaultPolicy = { rate:null, reserve:null, depreciation:null, minimumDays:90, minimumTrips:5,
  minutes:{ scheduled:null, repair:null, claims:null, recovery:null, admin:null }, benchmarks };
function policyFor(input = {}) {
  function number(x, max, optional = false, min = 0) {
    if (optional && (x == null || x === "")) return null;
    invalid(typeof x !== "number" || !Number.isFinite(x) || x < min || x > max,"Invalid financial or labor assumption.");
    return x;
  }
  const rules = {};
  for (const [key,initial] of Object.entries(benchmarks)) {
    const row = input.benchmarks?.[key] ?? initial;
    invalid(!Array.isArray(row) || row.length !== 3, "Each benchmark needs weight, poor and strong values.");
    const [weight,poor,strong] = row;
    number(weight,10000); number(poor,1e8,false,-1e8); number(strong,1e8,false,-1e8);
    invalid((strong-poor)*(initial[2]-initial[1]) <= 0, "Check benchmark direction and bounds for " + key);
    rules[key] = [weight,poor,strong];
  }
  invalid(!Object.values(rules).some(row => row[0]>0),"Choose at least one positive weight.");
  const minutes = Object.fromEntries(Object.keys(defaultPolicy.minutes).map(k => [k, number(input.minutes?.[k],1440,true)]));
  return { benchmarks:rules, rate:number(input.rate,10000,true), reserve:number(input.reserve,100,true),
    depreciation:number(input.depreciation,1,true), minimumDays:number(input.minimumDays ?? 90,3650,false,1),
    minimumTrips:number(input.minimumTrips ?? 5,10000,false,1), minutes };
}

function period(query = {}, now = Date.now()) {
  const today = local(now).startOf("day");
  const range = query.range || "90d";
  let start, end = today;
  if (range === "custom") {
    start = midnight(query.start || "");
    end = midnight(query.end || "");
    invalid(!start.isValid || !end.isValid || start > end || end > today || start.year < 1990, "Choose valid historical dates in order.");
  } else if (range !== "all") {
    invalid(!["30d","90d","180d","365d"].includes(range),"Unsupported range.");
    start = today.minus({ days:parseInt(range,10)-1 });
  }
  return { from:start?.toMillis() ?? null, to:Math.min(end.plus({days:1}).toMillis(), now), start:start?.toISODate() ?? null, end:end.toISODate(), range };
}

// Use half-open intervals. Rental wins over an overlapping shop estimate, and
// explicit availability observations win over inferred maintenance tickets.
function availability(from,to,intervals) {
  const hours = { rented:0, available:0, scheduled:0, repair:0, owner:0, platform:0, unknown:0 };
  const points = new Map([[from,[]],[to,[]]]);
  const change = (time,kind,delta) => { if (!points.has(time)) points.set(time,[]); points.get(time).push([kind,delta]); };
  for (const {start,end,kind} of intervals) {
    if (!overlap(from,to,start,end)) continue;
    change(Math.max(start,from),kind,1);
    change(Math.min(end,to),kind,-1);
  }
  const active = new Map();
  let last=from, conflict=0, inferred=0;
  for (const time of [...points.keys()].sort((a,b)=>a-b)) {
    const length = (time-last)/3600000;
    const keys = [...active.keys()].filter(k=>active.get(k)>0);
    const selected = ["rented","repair","scheduled","platform","owner","available","taskRepair","taskScheduled"].find(k=>active.get(k)>0);
    if (keys.length>1 && keys.some(k=>k!=="available") && (keys.includes("rented") || keys.filter(k=>k!=="available").length>1)) conflict+=length;
    if (selected==="taskRepair" || selected==="taskScheduled") inferred+=length;
    hours[selected==="taskRepair"?"repair":selected==="taskScheduled"?"scheduled":selected||"unknown"]+=length;
    for (const [kind,delta] of points.get(time)) active.set(kind,(active.get(kind)||0)+delta);
    last=time;
  }
  return { ...hours, conflict, inferred };
}

function scoreVehicle(row, policy) {
  const total = sum(Object.values(policy.benchmarks).map(rule=>rule[0]));
  const maturity = Math.min(1,row.days/policy.minimumDays,row.count/policy.minimumTrips);
  const components = Object.entries(policy.benchmarks).map(([key,[weight,poor,strong]])=>{
    const raw=row[key], share=weight/total;
    const quality = raw == null ? null : cap((raw-poor)/(strong-poor));
    const reliability = key==="maintenanceShare" ? row.availabilityCoverage :
      ["perHour","monthlyHours"].includes(key) ? row.laborConfidence :
      key==="interventions" ? row.interventionCoverage : key==="maintenancePerK" ? row.mileageConfidence : row.financialConfidence;
    return {key, raw, share, quality, reliability, points:quality==null?null:share*100*quality*reliability*maturity};
  });
  const known=components.filter(c=>c.points!=null && c.share>0);
  const coverage=sum(known.map(c=>c.share*c.reliability))*maturity;
  const ranked=[...known].sort((a,b)=>b.quality-a.quality);
  const score = row.monthly == null || !row.count || !coverage ? null : Math.round(sum(known.map(c=>c.points)));
  return {score,coverage,components,strongest:ranked[0]?.key,weakest:ranked.at(-1)?.key,
    confidence:score==null?"Insufficient":maturity<1?"Provisional":coverage>=0.8?"High":coverage>=0.55?"Moderate":"Limited"};
}

function prepare(input,window) {
  const {vehicles,trips,expenses,events,tasks,logs,intervals,readings} = input;
  const groups=new Map(vehicles.map(v=>[String(v.id),{v,trips:[],events:[],costs:[],logs:[],windows:[],readings:[],issues:[],capital:0}]));
  const linked=new Map(), excluded=[];
  const add=(id,key,item)=>groups.get(String(id))?.[key].push(item);
  for (const t of trips) {
    const start=ms(t.trip_start), end=ms(t.returned_at || t.trip_end);
    if (isTripCanceledForBusinessMetrics(t) || t.deleted_at) continue;
    if (!groups.has(String(t.vehicle_id)) || !(end>start)) { excluded.push("Unmatched or invalid reservation " + t.id); continue; }
    linked.set(String(t.id),String(t.vehicle_id));
    const done=Boolean(t.returned_at || t.closed_out || ["check_in","awaiting_expenses","complete","closed"].includes(t.workflow_stage) || /^(past|completed?|finished|closed)$/i.test(t.status));
    const trip={...t,start,end,done:done && end<=input.now,departureAirport:airport(t.pickup_location),returnAirport:airport(t.return_location)};
    add(t.vehicle_id,"trips",trip);
  }
  const basis=new Map();
  for (const [id,g] of groups) {
    const {v}=g;
    const service=v.placed_in_service_date || v.onboarding_date || v.purchase_date;
    g.inferred=!service;
    const first=Math.min(...g.trips.map(t=>t.start),...expenses.filter(e=>String(e.vehicle_id)===id).map(e=>ms(e.date)),
      ...events.filter(e=>String(e.vehicle_id)===id).map(e=>ms(e.at)),...intervals.filter(e=>String(e.vehicle_id)===id).map(e=>ms(e.start)));
    g.start=service?midnight(String(service).slice(0,10)).toMillis():Number.isFinite(first)?local(first).startOf("day").toMillis():null;
    g.end=v.retired_at ? midnight(String(v.retired_at).slice(0,10)).toMillis() : window.to;
    g.capitalKnown=value(v.purchase_price) ?? value(v.acquisition_cost);
    g.trips.sort((a,b)=>a.start-b.start);
    if (g.start==null) { excluded.push(v.vehicle_name + ": no service date or dated activity"); continue; }
    if (g.end<=Math.max(g.start,window.from??g.start) || g.start>=window.to) continue;
    const days=local(Math.min(g.end,window.to)).diff(local(Math.max(g.start,window.from??g.start)),"days").days;
    const miles=sum(g.trips.filter(t=>t.done && t.starting_odometer>0 && t.ending_odometer>=t.starting_odometer)
      .map(t=>(t.ending_odometer-t.starting_odometer)*overlap(t.start,t.end,window.from??g.start,window.to)/(t.end-t.start)));
    basis.set(id,{days_available:days,total_miles_basis:miles,include_in_shared_allocations:v.trip_eligible!==false});
  }
  const seen=new Set(), fingerprints=new Set(), linkedExpenses=new Set();
  const fleetMiles=sum([...basis.values()].filter(r=>r.include_in_shared_allocations).map(r=>r.total_miles_basis));
  for(const e of expenses) {
    if(seen.has(String(e.id))) continue;
    seen.add(String(e.id));
    const at=midnight(String(e.date).slice(0,10)).toMillis();
    const kind=classifyExpense(e), vehicle=String(e.vehicle_id??linked.get(String(e.trip_id)));
    if(kind==="startup") {
      if(groups.has(vehicle) && at<window.to) groups.get(vehicle).capital+=getExpenseTotal(e);
      continue;
    }
    if(at<(window.from??-Infinity)||at>=window.to)continue;
    const key=[vehicle,e.trip_id,e.category,e.vendor,e.date,e.price,e.tax,e.expense_scope].join("|");
    if(fingerprints.has(key)) { excluded.push("Possible duplicate expense #"+e.id+" counted once pending review"); continue; }
    fingerprints.add(key);
    const allocations=allocateExpenseAmount(e,basis,linked,fleetMiles);
    if(!allocations.length){excluded.push("Unassigned expense #"+e.id);continue;}
    linkedExpenses.add(String(e.id));
    for(const [id,amount] of allocations) {
      if(!amount)continue;
      add(id,"costs",{at,amount,kind,category:e.category,tripId:e.trip_id,shared:(e.expense_scope||"direct")!=="direct",id:e.id});
    }
  }
  const eventsByTask=new Map();
  for(const e of events) {
    if(e.task_id) eventsByTask.set(String(e.task_id),e);
    add(e.vehicle_id,"events",{...e,at:ms(e.at)});
    if(e.cost!=null && !e.expense_id && !linkedExpenses.has(String(e.expense_id))) {
      const g=groups.get(String(e.vehicle_id));
      if(!g)continue;
      const same=g.costs.some(c=>day(c.at)===day(ms(e.at)) && Math.abs(c.amount-Number(e.cost))<0.005);
      if(same)g.issues.push("Possible matching shop cost excluded for event "+e.id);
      else g.costs.push({at:ms(e.at),amount:Number(e.cost),kind:"maintenance",category:e.event_type,tripId:e.trip_id,shared:false,id:"event-"+e.id});
    }
  }
  for(const task of tasks) {
    const start=ms(task.created_at), end=task.status==="resolved"?ms(task.updated_at):input.now;
    if(task.blocks_rental && end>start) add(task.vehicle_id,"windows",{start,end,kind:task.unscheduled?"taskRepair":"taskScheduled"});
    if(task.status==="resolved" && !eventsByTask.has(String(task.id))) add(task.vehicle_id,"events",{...task,at:end,id:"task-"+task.id});
  }
  for(const row of logs) add(row.vehicle_id,"logs",{...row,at:ms(row.worked_at)});
  for(const r of readings) add(r.vehicle_id,"readings",{at:ms(r.at),miles:value(r.odometer_miles)});
  for(const entry of intervals) add(entry.vehicle_id,"windows",{kind:entry.kind,start:ms(entry.start),end:ms(entry.end)});
  return {groups:[...groups.values()].filter(g=>basis.has(String(g.v.id))),excluded};
}

function tripLabor(t,input) {
  const minutes={};
  for (const [phase,at] of [["departure",t.start],["return",t.end]]) {
    const event=makeEvent(t,phase,at,input.config,input.learned);
    for (const a of event.activities) {
      const key=activityMap[a.key];
      minutes[key]=(minutes[key]||0)+a.minutes*a.probability;
    }
  }
  for(const [key,x] of [["clean",t.owner_cleaning_minutes],["airport",t.owner_delivery_minutes],["communication",t.owner_admin_minutes]]) {
    if(value(x)!=null) minutes[key]=Number(x);
  }
  return minutes;
}
function vehicleReport(g,window,input,policy) {
  const {v}=g;
  const from=Math.max(window.from??g.start,g.start), to=Math.min(g.end,window.to);
  if(!(to>from))return null;
  const days=local(to).diff(local(from),"days").days, months=days/MONTH;
  const within=at=>at>=from && at<to;
  const flags=[...g.issues];
  if(g.inferred)flags.push("Service date inferred from first activity");
  const costRows=g.costs.filter(c=>within(c.at));
  const fixed=costRows.filter(c=>c.shared);
  const direct=sum(costRows.filter(c=>!c.shared).map(c=>c.amount)), shared=sum(fixed.map(c=>c.amount));
  const repairs=costRows.filter(c=>["maintenance","repair"].includes(c.kind) && !/clean|wash|detail/i.test(c.category||""));
  const serviceCost=sum(repairs.map(c=>c.amount));
  const spending=costRows.length ? direct+shared : null;
  if(spending==null)flags.push("No operating ledger entries in range");
  const maintenance=spending==null ? null : serviceCost;
  const rate=policy.rate??value(v.owner_hourly_rate_override)??value(input.business.target_owner_hourly_rate);
  const manual=new Map(), labor={}, trips=[], windows=[...g.windows], monthly=new Map();
  let ownerMinutes=0,estimated=0,paid=0,passive=0,missingLabor=0,interventions=0;
  const byMonth=at=>{
    const key=day(at).slice(0,7);
    if(!monthly.has(key))monthly.set(key,{month:key,payout:0,cost:0,minutes:0,missing:false});
    return monthly.get(key);
  };
  for (let cursor=local(from).startOf("month");cursor.toMillis()<to;cursor=cursor.plus({months:1})) byMonth(cursor.toMillis());
  for (const c of costRows) byMonth(c.at).cost+=c.amount;
  const laborKey=(at,k)=>day(at)+":"+k;
  const addLabor=(k,minutes,at,type,trip=null)=>{
    if(!within(at))return;
    if(type==="estimate" && manual.has(laborKey(at,k)))return;
    if(minutes==null){missingLabor++;return;}
    const bucket=labor[k]??={measured:0,estimate:0,paid:0,passive:0};
    bucket[type]+=minutes;
    if(type==="paid"){paid+=minutes;return;}
    if(type==="passive"){passive+=minutes;return;}
    ownerMinutes+=minutes;
    if(type==="estimate")estimated+=minutes;
    byMonth(at).minutes+=minutes;
    if(trip)trip.minutes+=minutes;
  };
  const logged=new Map();
  for(const row of g.logs) {
    if(!within(row.at)||row.status==="pending")continue;
    if(row.activity.startsWith("scale:")) {
      const [,type,k]=row.activity.split(":");
      if(!Object.hasOwn(categories,k))continue;
      if(type!=="passive")manual.set(laborKey(row.at,k),true);
      addLabor(k,Number(row.minutes),row.at,type);
      if(["claims","recovery"].includes(k) && type!=="passive")interventions++;
    } else if(row.trip_id!=null) {
      const key=String(row.trip_id)+":"+row.activity;
      logged.set(key,(logged.get(key)||0)+Number(row.minutes));
    } else if(activityMap[row.activity]) {
      const k=activityMap[row.activity];
      manual.set(laborKey(row.at,k),true);
      addLabor(k,Number(row.minutes),row.at,"measured");
    }
  }
  let payout=0,gross=0,recovered=0,rentalDays=0,missingPayout=0,missingGross=0,missingMiles=0,tripMiles=0,discounts=0;
  let missingDiscounts=0,turns=0,completed=0,missingLocation=0,unsettled=0,airportTrips=0;
  for(const t of g.trips) {
    const elapsed=overlap(from,to,t.start,t.end);
    if(!elapsed)continue;
    if(!t.done) {
      if(t.start<input.now && (t.workflow_stage==="in_progress" || t.workflow_stage==="ready_for_handoff" && t.end<input.now)) unsettled++;
      continue;
    }
    const fraction=elapsed/(t.end-t.start), host=value(t.amount);
    const miles=t.starting_odometer>0 && t.ending_odometer>=t.starting_odometer ? t.ending_odometer-t.starting_odometer : null;
    const ancillary=sum([t.delivery_fee_collected,t.extras_collected,t.fuel_reimbursement_total??t.fuel_reimbursed,
      t.cleaning_reimbursed,t.ticket_reimbursed,t.smoking_reimbursed,
      isTripTollRecovered(t)?t.toll_charged_total??t.tolls_collected:null].filter(x=>value(x)!=null).map(Number));
    const endInside=within(t.end);
    if(endInside)completed++;
    if(within(t.start))turns++;
    if(t.departureAirport||t.returnAirport)airportTrips++;
    if(!t.pickup_location || !t.return_location)missingLocation++;
    if(host==null)missingPayout++; else payout+=host*fraction;
    if(value(t.gross)==null)missingGross++; else gross+=Number(t.gross)*fraction;
    if(value(t.discount)==null)missingDiscounts++; else discounts+=Number(t.discount)*fraction;
    recovered+=ancillary*fraction;
    rentalDays+=elapsed/DAY;
    if(miles==null)missingMiles++;else tripMiles+=miles*fraction;
    windows.push({start:t.start,end:t.end,kind:"rented"});
    for(let cursor=local(Math.max(t.start,from));cursor.toMillis()<Math.min(to,t.end);cursor=cursor.startOf("month").plus({months:1})) {
      const bucket=byMonth(cursor.toMillis());
      if(host==null)bucket.missing=true;
      else bucket.payout+=(host+ancillary)*overlap(t.start,t.end,cursor.toMillis(),Math.min(to,cursor.startOf("month").plus({months:1}).toMillis()))/(t.end-t.start);
    }
    const detail={id:t.id,reservation:String(t.reservation_id||t.id),days:(t.end-t.start)/DAY,host,ancillary,miles,
      discount:value(t.discount),minutes:0,finished:endInside,full:elapsed===t.end-t.start,airport:t.departureAirport||t.returnAirport};
    trips.push(detail);
    const estimates=tripLabor(t,input);
    const recordedCategories=new Set();
    for(const [activity,k] of Object.entries(activityMap)){
      const key=String(t.id)+":"+activity;
      if(!logged.has(key))continue;
      const at=["returnInspection","interior","exterior","heavy","fuel","retrieval"].includes(activity)?t.end:t.start;
      if(!manual.has(laborKey(at,k)))addLabor(k,logged.get(key),at,"measured",detail);
      logged.delete(key);
      recordedCategories.add(activity);
    }
    for(const [key,minutes] of Object.entries(estimates)) {
      const at=["clean","fuel"].includes(key)?t.end:t.start;
      const recorded={clean:t.owner_cleaning_minutes,airport:t.owner_delivery_minutes,communication:t.owner_admin_minutes}[key];
      if(value(recorded)!=null) {
        if(!manual.has(laborKey(at,key)) && ![...recordedCategories].some(a=>activityMap[a]===key))addLabor(key,minutes,at,"measured",detail);
      }
    }
    for(const [phase,at] of [["departure",t.start],["return",t.end]]) {
      for(const a of makeEvent(t,phase,at,input.config,input.learned).activities) {
        const k=activityMap[a.key];
        if(recordedCategories.has(a.key) || value({clean:t.owner_cleaning_minutes,airport:t.owner_delivery_minutes,communication:t.owner_admin_minutes}[k])!=null)continue;
        addLabor(k,a.minutes*a.probability,at,"estimate",detail);
      }
    }
  }
  for(const [key,minutes] of logged) {
    const row=g.logs.find(r=>String(r.trip_id)+":"+r.activity===key);
    if(row && activityMap[row.activity] && !manual.has(laborKey(row.at,activityMap[row.activity])))addLabor(activityMap[row.activity],minutes,row.at,"measured");
  }
  const repairEvents=[], eventCounts={}, eventDates=[];
  for(const e of g.events.filter(e=>within(e.at)).sort((a,b)=>a.at-b.at)) {
    const code=String(e.event_type || "unknown").toLowerCase();
    const k=/claim|damage_report/.test(code)?"claims":/towing|roadside|recovery/.test(code)?"recovery":
      /clean|detail|wash/.test(code)?"clean":/refuel|charging/.test(code)?"fuel":
      /repair|replace_broken|breakdown|unscheduled/.test(code) || e.unscheduled ? "repair" :
      /admin|paperwork/.test(code)?"admin":"scheduled";
    if(["repair","claims","recovery"].includes(k))interventions++;
    if(k==="repair") {
      repairEvents.push(e);
      eventCounts[code]=(eventCounts[code]||0)+1;
    }
    if(["scheduled","repair"].includes(k))eventDates.push(e.at);
    if(manual.has(laborKey(e.at,k))) continue;
    if(e.source==="shop" || e.vendor) {
      if(value(e.actual_labor_hours)!=null)addLabor(k,Number(e.actual_labor_hours)*60,e.at,"paid");
      else flags.push("Shop duration missing for "+e.id);
      continue;
    }
    const loggedHours=value(e.actual_labor_hours), suggested=value(e.estimated_labor_hours);
    const mins=loggedHours!=null?loggedHours*60:suggested!=null?suggested*60:policy.minutes[k];
    if(e.task_type==="manual_todo" && !e.unscheduled && !/maintenance|repair|oil|brake|tire|inspection/i.test(e.title||"")) {
      addLabor("admin",mins,e.at,loggedHours==null?"estimate":"measured");
    } else addLabor(k,mins,e.at,loggedHours==null?"estimate":"measured");
  }
  const coverage=availability(from,to,windows);
  const maintenanceHours=coverage.scheduled+coverage.repair;
  const hasDowntimeEvidence=maintenanceHours>0 || coverage.available>0;
  const totalHours=(to-from)/3600000;
  const unblocked=coverage.rented+coverage.available;
  const availabilityCoverage=1-coverage.unknown/totalHours;
  const odos=g.readings.filter(r=>r.miles>0 && r.at>=from && r.at<=to).sort((a,b)=>a.at-b.at);
  const completeOdo=odos.length>=2 && day(odos[0].at)===day(from) && day(odos.at(-1).at)===day(to-1)
    && odos.every((row,index)=>!index||row.miles>=odos[index-1].miles);
  const miles=completeOdo ? odos.at(-1).miles-odos[0].miles : trips.length && !missingMiles ? tripMiles : null;
  const cost= g.capitalKnown>0 ? g.capitalKnown : g.capital>0 ? g.capital : null;
  const earnings=missingPayout || !trips.length ? null : payout;
  const net=earnings==null || spending==null ? null : earnings+recovered-spending;
  const hours=missingLabor || (!Object.keys(labor).length && !trips.length) ? null : ownerMinutes/60;
  const burden=hours!=null && rate!=null ? rate*hours : null;
  const reserveCost=policy.reserve==null ? maintenance : miles==null ? null : policy.reserve*miles;
  const depreciation=policy.depreciation==null ? null : cost==null?null:Math.min(cost,cost*policy.depreciation*days/365.25);
  const normalized=net==null || reserveCost==null || depreciation==null ? null : net+maintenance-reserveCost-depreciation;
  const billedDays=days/MONTH;
  const warnings=[...new Set(flags)];
  if(!cost)warnings.push("Acquisition price missing");
  if(g.capitalKnown==null && g.capital>0)warnings.push("Capital inferred from onboarding ledger");
  if(missingPayout)warnings.push(missingPayout+" missing reservation payouts");
  if(!trips.length)warnings.push("No completed rental evidence");
  if(missingLabor)warnings.push(missingLabor+" activities lack hours or defaults");
  if(missingMiles || !completeOdo)warnings.push("Incomplete fleet odometer coverage; verified reservation bookends used where possible");
  if(missingLocation)warnings.push(missingLocation+" reservations missing handoff locations");
  if(unsettled)warnings.push(unsettled+" open rentals excluded from completed earnings");
  if(coverage.unknown>0)warnings.push("Unobserved availability remains unknown");
  if(coverage.conflict>0)warnings.push("Conflicting intervals reconciled by precedence");
  if(coverage.inferred>0)warnings.push("Rental-blocking task timestamps approximate shop time");
  if(estimated>0)warnings.push("Includes modeled activity minutes");
  const ownerProfit=net!=null&&burden!=null?net-burden:null;
  const intervalsBetween=repairEvents.slice(1).map((e,i)=>({days:(e.at-repairEvents[i].at)/DAY,
    miles:e.odometer_miles!=null && repairEvents[i].odometer_miles>0 && Number(e.odometer_miles)>=Number(repairEvents[i].odometer_miles)?e.odometer_miles-repairEvents[i].odometer_miles:null}));
  const knownDowntime=g.windows.filter(w=>["scheduled","repair","taskScheduled","taskRepair"].includes(w.kind)&&w.start>=from&&w.end<to&&w.end<input.now);
  const monthly=ratio(net,months);
  const earningsPerDay=ratio(earnings,rentalDays);
  const modeledLost=hasDowntimeEvidence && unblocked>0 && earningsPerDay!=null
    ? maintenanceHours/24*earningsPerDay*coverage.rented/unblocked : null;
  const evidence=g.inferred?0.65:1;
  const metrics={
    id:String(v.vehicle_id??v.id),name:v.vehicle_name || v.nickname || v.model || String(v.id),
    model:[v.year,v.make,v.model].filter(Boolean).join(" "),active:v.is_active!==false && !v.retired_at,
    start:day(from),end:day(to-1),days,months,capital:cost,value:value(v.market_value),valueDate:v.market_date,
    gross:missingGross||!trips.length?null:gross,earnings,recovered:trips.length?recovered:null,
    direct:spending==null?null:direct,shared:spending==null?null:shared,maintenance,spending,net,monthly,
    perDay:ratio(net,days),perRental:ratio(net,rentalDays),perTrip:ratio(net,completed),rentalDays,count:completed,
    maintenancePerK:ratio(maintenance,miles)==null?null:1000*maintenance/miles,perMile:ratio(spending,miles),
    roi:ratio(monthly,cost)==null?null:12*monthly/cost,payback:ratio(cost,monthly),
    depreciation,reserveCost,normalized,normalizedMonthly:ratio(normalized,months),rate,ownerProfit,
    economic:normalized==null||burden==null?null:normalized-burden,economicMonthly:normalized==null||burden==null?null:(normalized-burden)/months,
    ownerAdjustedMonthly:ratio(ownerProfit,months),miles,tripMiles:!trips.length||missingMiles?null:tripMiles,
    mileageSource:completeOdo?"Vehicle readings":missingMiles || !trips.length?"Unavailable":"Rental bookends",
    hours,monthlyHours:ratio(hours,months),hoursPerTrip:ratio(hours,completed),hoursPerK:ratio(hours,miles)==null?null:1000*hours/miles,
    perHour:ratio(net,hours),scheduledHours:labor.scheduled? (labor.scheduled.measured+labor.scheduled.estimate)/60:null,
    repairHours:labor.repair?(labor.repair.measured+labor.repair.estimate)/60:null,
    interventions:(eventDates.length||interventions||hasDowntimeEvidence)?interventions/months:null,
    turnover:turns/months,averageDuration:mean(trips.filter(t=>t.finished).map(t=>t.days)),
    occupancy:coverage.rented/totalHours,airportTrips, labor, paidHours:paid/60,passiveHours:passive/60,
    estimatedHours:estimated/60, measuredHours:(ownerMinutes-estimated)/60, maintenanceHours:hasDowntimeEvidence?maintenanceHours:null,
    maintenanceDays:hasDowntimeEvidence?maintenanceHours/24:null,maintenanceShare:hasDowntimeEvidence?maintenanceHours/totalHours:null,
    unscheduledHours:hasDowntimeEvidence?coverage.repair:null,availability:coverage,availabilityCoverage,
    eventCount:eventDates.length||hasDowntimeEvidence?eventDates.length:null,frequency:eventDates.length||hasDowntimeEvidence?eventDates.length/months:null,
    repairDays:mean(intervalsBetween.map(row=>row.days)),repairMiles:mean(intervalsBetween.map(row=>row.miles)),
    restoration:mean(knownDowntime.map(w=>(w.end-w.start)/3600000)), recurring:Object.entries(eventCounts).filter(([,count])=>count>1),
    lost:modeledLost, flags:warnings, financialConfidence:evidence*(unsettled?0.7:1)*(flags.length?0.8:1),
    laborConfidence:hours==null?0:(ownerMinutes>0?1-0.4*estimated/ownerMinutes:1)*(missingLocation?0.7:1),
    interventionCoverage:availabilityCoverage|| (interventions?0.5:0),mileageConfidence:completeOdo?1:0.7,
    trend:[...monthly.values()].map(m=>({month:m.month,net:m.missing?null:dollars(m.payout-m.cost),hours:dollars(m.minutes/60)})),
    costDetail:costRows.map(c=>({category:c.category||"Uncategorized",amount:dollars(c.amount),date:day(c.at),shared:c.shared,id:c.id})),
  };
  metrics.scorecard=scoreVehicle(metrics,policy);
  for(const t of trips.filter(t=>t.finished)) {
    const attributed=costRows.filter(c=>String(c.tripId)===String(t.id));
    const turnover=attributed.filter(c=>/clean|fuel|delivery|parking|wash|charge/i.test(c.category));
    const allocated=spending==null || !t.full || !rentalDays ? null :
      sum(attributed.map(c=>c.amount))+sum(costRows.filter(c=>!c.tripId).map(c=>c.amount))*t.days/rentalDays;
    t.net=t.host==null||allocated==null?null:t.host+t.ancillary-allocated;
    t.hours=t.full && hours!=null && rentalDays ? (t.minutes+(ownerMinutes-sum(trips.map(trip=>trip.minutes)))*t.days/rentalDays)/60:null;
    t.turnCost=turnover.length?sum(turnover.map(c=>c.amount)):null;
    t.calendar=t.full && rentalDays ? days*t.days/rentalDays:null;
  }
  return {metrics, trips:trips.filter(t=>t.finished)};
}
