/* Randomized stress test for scheduling.js.
   Usage: node tools/simulate.js [scenarios=100] [weeks=6] [seed=1]
   Every scenario draws a roster (size, FTE mix, locks, preferences, certification), a coverage
   requirement, holidays and a stream of requests, then schedules consecutive weeks from empty.
   Hard rules are re-checked here by code that shares nothing with the engine. */
const S = require('../scheduling.js');
const [N = 100, WEEKS = 6, SEED = 1] = process.argv.slice(2).map(Number);
const JSON_OUT = process.argv.includes('--json');
const RULES = process.env.RULES ? JSON.parse(process.env.RULES) : undefined; // e.g. RULES='{"weights":{"cert":15}}'

function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const DAY = 86400000, START = '2027-01-04'; // a Monday
const dn = iso => Math.round(Date.parse(iso + 'T00:00:00Z') / DAY);
const abs = a => dn(a.date) * 24 + a.start;
const isNight = h => h >= 19 || h < 7;

function makeScenario(seed) {
  const r = rng(seed), pick = arr => arr[Math.floor(r() * arr.length)], chance = p => r() < p;
  const size = 5 + Math.floor(r() * 12); // 5..16 nurses
  const nurses = [];
  const managers = chance(0.7) ? 1 + (chance(0.25) ? 1 : 0) : 0;
  for (let i = 0; i < size; i++) {
    const mgr = i < managers;
    const lean = r(); // day person, night person, or flexible
    const shiftType = mgr ? 'day' : chance(0.12) ? 'night' : chance(0.08) ? 'day' : 'any';
    const prefs = shiftType === 'night' ? [19] : shiftType === 'day' ? [7] : lean < 0.45 ? [7] : lean < 0.75 ? [19] : lean < 0.92 ? [7, 19] : [];
    nurses.push({ id: 'n' + i, name: 'N' + i, role: mgr ? 'Manager' : 'RN', fte: mgr ? 1 : pick([1, 1, 1, 1, 0.9, 0.8, 0.6, 0.5, 0.5, 0.3]),
      cert: mgr || chance(0.75), shiftType, prefs });
  }
  for (let i = 0; i < 3; i++) nurses.push({ id: 'a' + i, name: 'A' + i, role: 'Aide', fte: 1, cert: false, shiftType: 'any', prefs: [7] });
  const requirement = { day: pick([1, 2, 2, 2, 3]), night: pick([1, 1, 1, 2]), floor: 1 };
  const holidays = chance(0.5) ? [S.addDays(START, Math.floor(r() * WEEKS * 7))] : [];
  const requestRate = pick([0, 0.05, 0.1, 0.15, 0.25]); // approved days off per nurse per week
  const requests = [];
  let rid = 0;
  for (let w = 0; w < WEEKS; w++) {
    for (const n of nurses) {
      if (n.role === 'Aide') continue;
      const day = () => S.addDays(START, w * 7 + Math.floor(r() * 7));
      if (chance(requestRate)) requests.push({ id: 'r' + rid++, nurseId: n.id, date: day(), type: chance(0.6) ? 'PTO' : 'Off', status: chance(0.85) ? 'approved' : 'denied' });
      if (chance(requestRate * 0.6)) {
        const start = n.shiftType === 'night' ? 19 : n.shiftType === 'day' ? 7 : pick([7, 19]);
        requests.push({ id: 'r' + rid++, nurseId: n.id, date: day(), type: 'Desired shift', start, duration: 12, status: chance(0.8) ? 'approved' : 'denied' });
      }
    }
  }
  const demand = 7 * (12 * Math.max(requirement.day, 1) + 12 * Math.max(requirement.night, 1));
  const rns = nurses.filter(n => n.role !== 'Aide');
  const contracted = rns.reduce((s, n) => s + n.fte * 36, 0);
  const nightCapable = rns.filter(n => n.shiftType !== 'day').length, dayCapable = rns.filter(n => n.shiftType !== 'night').length;
  return { seed, nurses, requirement, holidays, requests, demand, contracted, ratio: contracted / demand, size, nightCapable, dayCapable, requestRate };
}

/* ---- independent audit of one finished schedule ---- */
function audit(sc, assignments) {
  const byId = new Map(sc.nurses.map(n => [n.id, n]));
  const v = { aide: 0, lock: 0, timeoff: 0, overlap: 0, rest: 0, manager: 0, cap: 0 };
  const off = new Set(sc.requests.filter(q => q.status === 'approved' && (q.type === 'PTO' || q.type === 'Off')).map(q => q.nurseId + '|' + q.date));
  const mine = new Map();
  for (const a of assignments) {
    const n = byId.get(a.nurseId);
    if (n.role === 'Aide') v.aide++;
    if (n.shiftType !== 'any' && n.shiftType !== (isNight(a.start) ? 'night' : 'day')) v.lock++;
    if (off.has(a.nurseId + '|' + a.date)) v.timeoff++;
    if (!mine.has(a.nurseId)) mine.set(a.nurseId, []);
    mine.get(a.nurseId).push(a);
  }
  let maxStreak = 0, flips = 0, fatigueDays = 0;
  for (const [, list] of mine) {
    list.sort((x, y) => abs(x) - abs(y));
    for (let i = 1; i < list.length; i++) {
      const gap = abs(list[i]) - (abs(list[i - 1]) + list[i - 1].duration);
      if (gap < 0) v.overlap++; else if (gap < 10) v.rest++;
      if (gap >= 0 && gap < 24 && isNight(list[i].start) !== isNight(list[i - 1].start)) flips++;
    }
    const days = [...new Set(list.map(a => dn(a.date)))].sort((x, y) => x - y);
    let run = 0, prev = null;
    for (const d of days) { run = prev !== null && d === prev + 1 ? run + 1 : 1; prev = d; maxStreak = Math.max(maxStreak, run); if (run > 3) fatigueDays++; }
  }
  const mgr = assignments.filter(a => byId.get(a.nurseId).role === 'Manager');
  for (let i = 0; i < mgr.length; i++) for (let j = i + 1; j < mgr.length; j++) {
    if (mgr[i].nurseId !== mgr[j].nurseId && abs(mgr[i]) < abs(mgr[j]) + mgr[j].duration && abs(mgr[j]) < abs(mgr[i]) + mgr[i].duration) v.manager++;
  }
  return { v, maxStreak, flips, fatigueDays };
}

/* ---- a deliberately simple comparator: chronological, fewest hours first, same hard rules ---- */
function naiveFill(sc, assignments, weekStart) {
  const out = [], w0 = dn(weekStart), byId = new Map(sc.nurses.map(n => [n.id, n]));
  const off = new Set(sc.requests.filter(q => q.status === 'approved' && (q.type === 'PTO' || q.type === 'Off')).map(q => q.nurseId + '|' + q.date));
  const all = () => assignments.concat(out);
  const reqAt = h => Math.max(h >= 7 && h < 19 ? sc.requirement.day : sc.requirement.night, 1);
  for (let d = 0; d < 7; d++) for (const start of [7, 19]) {
    const date = S.addDays(weekStart, d), s = (w0 + d) * 24 + start, need = reqAt(start);
    for (let k = all().filter(a => byId.get(a.nurseId).role !== 'Aide' && abs(a) <= s && abs(a) + a.duration >= s + 12).length; k < need; k++) {
      const ok = sc.nurses.filter(n => {
        if (n.role === 'Aide' || off.has(n.id + '|' + date)) return false;
        if (n.shiftType !== 'any' && n.shiftType !== (start === 19 ? 'night' : 'day')) return false;
        const list = all().filter(a => a.nurseId === n.id);
        if (list.some(a => { const g = s >= abs(a) + a.duration ? s - abs(a) - a.duration : abs(a) - (s + 12); return g < 10; })) return false;
        if (list.filter(a => dn(a.date) >= w0 && dn(a.date) < w0 + 7).reduce((x, a) => x + a.duration, 0) + 12 > 60) return false;
        if (n.role === 'Manager' && all().some(a => byId.get(a.nurseId).role === 'Manager' && abs(a) < s + 12 && s < abs(a) + a.duration)) return false;
        return true;
      });
      if (!ok.length) break;
      const hrs = n => all().filter(a => a.nurseId === n.id && dn(a.date) >= w0 && dn(a.date) < w0 + 7).reduce((x, a) => x + a.duration, 0);
      ok.sort((a, b) => hrs(a) - hrs(b));
      out.push({ id: 'nv' + date + start + k, nurseId: ok[0].id, date, start, duration: 12 });
    }
  }
  return out;
}

function measure(sc, assignments, extra) {
  const rns = sc.nurses.filter(n => n.role !== 'Aide'), byId = new Map(sc.nurses.map(n => [n.id, n]));
  const end = S.addDays(START, WEEKS * 7 - 1);
  const reqAt = h => Math.max(h >= 7 && h < 19 ? sc.requirement.day : sc.requirement.night, 1);
  const cov = new Int16Array(WEEKS * 168), cert = new Int16Array(WEEKS * 168), base = dn(START) * 24;
  for (const a of assignments) for (let t = Math.max(0, abs(a) - base); t < Math.min(cov.length, abs(a) + a.duration - base); t++) { cov[t]++; if (byId.get(a.nurseId).cert) cert[t]++; }
  let short = 0, uncert = 0, over = 0;
  for (let t = 7; t < cov.length; t++) { const need = reqAt(t % 24); if (cov[t] < need) short += need - cov[t]; if (cov[t] > need) over += cov[t] - need; if (cov[t] > 0 && !cert[t]) uncert++; }
  // hours against contract, per nurse per week
  let overtime = 0, capWeeks = 0, devSum = 0, devN = 0, underSum = 0;
  const util = [], grp = { part: [], full: [], night: [], day: [], uncert: [] };
  for (const n of rns) {
    let total = 0;
    for (let w = 0; w < WEEKS; w++) {
      const lo = dn(START) + w * 7;
      const h = assignments.filter(a => a.nurseId === n.id && dn(a.date) >= lo && dn(a.date) < lo + 7).reduce((x, a) => x + a.duration, 0);
      total += h; overtime += Math.max(0, h - 40); if (h > 60) capWeeks++;
    }
    util.push(total / (WEEKS * n.fte * 36));
    (n.fte <= 0.6 ? grp.part : grp.full).push(util[util.length - 1]);
    if (n.role !== 'Manager') (n.prefs.length === 1 && n.prefs[0] === 19 ? grp.night : grp.day).push(util[util.length - 1]);
    if (!n.cert) grp.uncert.push(util[util.length - 1]);
  }
  const meanU = util.reduce((a, b) => a + b, 0) / util.length;
  const utilSd = Math.sqrt(util.reduce((a, u) => a + (u - meanU) ** 2, 0) / util.length);
  const L = S.equityLedger({ nurses: sc.nurses, assignments, requests: sc.requests, holidays: sc.holidays, asOf: end });
  // preferences
  let prefHit = 0, prefTotal = 0;
  for (const a of assignments) { const n = byId.get(a.nurseId); if (!n.prefs.length) continue; prefTotal++; if (n.prefs.some(p => Math.min(Math.abs(p - a.start), 24 - Math.abs(p - a.start)) <= 2)) prefHit++; }
  const wanted = sc.requests.filter(q => q.type === 'Desired shift' && q.status === 'approved');
  const honored = wanted.filter(q => assignments.some(a => a.nurseId === q.nurseId && a.date === q.date && Math.abs(a.start - q.start) <= 2)).length;
  const au = audit(sc, assignments);
  const m = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const groups = { part: m(grp.part), full: m(grp.full), night: m(grp.night), day: m(grp.day), uncert: m(grp.uncert) };
  return { short, shortPct: short / (WEEKS * sc.demand), over, uncert, overtime, capWeeks, utilSd, meanU, equitySd: L.sd, equityRange: L.max - L.min,
    groups, prefRate: prefTotal ? prefHit / prefTotal : null, wanted: wanted.length, honored, ...au, ...extra };
}

function runScenario(seed) {
  const sc = makeScenario(seed);
  let eng = [], nv = [], ms = 0, capOverrides = 0, moves = 0;
  const co = { total: 0, covered: 0, overtime: 0, overCap: 0, nobody: 0, lostHours: 0 }, cr = rng(seed + 777);
  let planned = []; // the schedule as auto-fill produced it, before any call-off changed who holds a shift
  for (let w = 0; w < WEEKS; w++) {
    const weekStart = S.addDays(START, w * 7);
    const t0 = process.hrtime.bigint();
    const r = S.autoFill({ nurses: sc.nurses, assignments: eng, requests: sc.requests, holidays: sc.holidays, requirement: sc.requirement, weekStart, rules: RULES, idPrefix: 'w' + w + '-' });
    ms = Math.max(ms, Number(process.hrtime.bigint() - t0) / 1e6);
    eng = eng.concat(r.added.map(({ why, auto, ...a }) => a)); capOverrides += r.capOverrides; moves += r.moves;
    planned = planned.concat(r.added.map(a => ({ nurseId: a.nurseId, date: a.date, start: a.start, duration: a.duration })));
    // Call-offs: about one a week. The top-ranked replacement under the cap takes the shift; if the
    // ranking is empty the shift is lost and its hours go uncovered.
    const calls = (cr() < 0.6 ? 1 : 0) + (cr() < 0.25 ? 1 : 0);
    for (let c = 0; c < calls; c++) {
      const thisWeek = eng.filter(a => dn(a.date) >= dn(weekStart) && dn(a.date) < dn(weekStart) + 7);
      if (!thisWeek.length) break;
      const target = thisWeek[Math.floor(cr() * thisWeek.length)];
      const out = S.rankReplacements({ nurses: sc.nurses, assignments: eng, requests: sc.requests, holidays: sc.holidays, requirement: sc.requirement, weekStart, rules: RULES, shiftId: target.id });
      co.total++;
      const pick = out.candidates.find(x => !x.overCap) || out.candidates[0];
      if (!pick) { co.nobody++; co.lostHours += target.duration; eng = eng.filter(a => a.id !== target.id); continue; }
      co.covered++; if (pick.overtime > 0) co.overtime++; if (pick.overCap) co.overCap++;
      target.nurseId = pick.nurseId;
    }
    nv = nv.concat(naiveFill(sc, nv, weekStart));
  }
  const inHorizon = a => dn(a.date) >= dn(START);
  // Why was an approved shift request not honored? Classified here, independently of the engine.
  const reasons = {};
  const byId = new Map(sc.nurses.map(n => [n.id, n]));
  for (const q of sc.requests.filter(q => q.type === 'Desired shift' && q.status === 'approved')) {
    if (planned.some(a => a.nurseId === q.nurseId && a.date === q.date && Math.abs(a.start - q.start) <= 2)) continue;
    const s = dn(q.date) * 24 + q.start, mine = planned.filter(a => a.nurseId === q.nurseId);
    const need = Math.max(q.start === 7 ? sc.requirement.day : sc.requirement.night, 1);
    const sameSlot = planned.filter(a => a.date === q.date && a.start === q.start);
    const rivals = sc.requests.filter(o => o !== q && o.type === 'Desired shift' && o.status === 'approved' && o.date === q.date && o.start === q.start).length;
    let why = 'unexplained';
    if (sc.requests.some(o => o.nurseId === q.nurseId && o.date === q.date && o.status === 'approved' && o.type !== 'Desired shift')) why = 'own approved time off that day';
    else if (sc.requests.some(o => o !== q && o.nurseId === q.nurseId && o.date === q.date && o.type === 'Desired shift' && o.status === 'approved')) why = 'two requests same day';
    else if (rivals >= need) why = 'more requests than slots';
    else if (byId.get(q.nurseId).role === 'Manager' && planned.some(a => a.nurseId !== q.nurseId && byId.get(a.nurseId).role === 'Manager' && abs(a) < s + 12 && s < abs(a) + a.duration)) why = 'another manager on';
    else if (mine.some(a => { const g = s >= abs(a) + a.duration ? s - abs(a) - a.duration : abs(a) - (s + 12); return g < 10; })) why = 'rest or overlap with own shift';
    else if (sameSlot.length >= need) why = 'slot already full';
    reasons[why] = (reasons[why] || 0) + 1;
  }
  const wantedList = sc.requests.filter(q => q.type === 'Desired shift' && q.status === 'approved');
  const honoredPlan = wantedList.filter(q => planned.some(a => a.nurseId === q.nurseId && a.date === q.date && Math.abs(a.start - q.start) <= 2)).length;
  return { sc, reasons, co, engine: measure(sc, eng, { ms, capOverrides, moves, honoredPlan }), naive: measure(sc, nv, {}) };
}

module.exports = { makeScenario, runScenario, START };
if (require.main !== module) return;

const results = [];
for (let i = 0; i < N; i++) results.push(runScenario(SEED * 1000 + i));
if (JSON_OUT) { console.log(JSON.stringify(results.map(r => ({ seed: r.sc.seed, co: r.co, size: r.sc.size, ratio: r.sc.ratio, req: r.sc.requirement, nightCapable: r.sc.nightCapable, requestRate: r.sc.requestRate, engine: r.engine, naive: r.naive })))); process.exit(0); }

const avg = (arr, f) => arr.length ? arr.reduce((s, x) => s + f(x), 0) / arr.length : NaN;
const pct = x => (100 * x).toFixed(1) + '%', f2 = x => Number.isFinite(x) ? x.toFixed(2) : 'n/a';
const hard = r => Object.values(r.engine.v).reduce((a, b) => a + b, 0) - r.engine.v.cap;
console.log(`${N} scenarios x ${WEEKS} weeks, seed ${SEED}`);
console.log(`hard-rule violations (independent audit): ${results.reduce((s, r) => s + hard(r), 0)}   weeks over the 60h cap: ${results.reduce((s, r) => s + r.engine.capWeeks, 0)} (reported overrides ${results.reduce((s, r) => s + r.engine.capOverrides, 0)})`);
const buckets = [['understaffed, under 0.9x', r => r.sc.ratio < 0.9], ['tight, 0.9 to 1.1x', r => r.sc.ratio >= 0.9 && r.sc.ratio < 1.1], ['comfortable, 1.1 to 1.5x', r => r.sc.ratio >= 1.1 && r.sc.ratio < 1.5], ['overstaffed, 1.5x and up', r => r.sc.ratio >= 1.5]];
const row = (label, rs, who) => console.log(`  ${label.padEnd(8)} short ${pct(avg(rs, r => r[who].shortPct)).padStart(6)}  fully covered ${String(rs.filter(r => r[who].short === 0).length).padStart(3)}/${rs.length}  OT h/wk ${f2(avg(rs, r => r[who].overtime / WEEKS)).padStart(6)}  util sd ${f2(avg(rs, r => r[who].utilSd))}  equity sd ${f2(avg(rs, r => r[who].equitySd)).padStart(5)}  pref ${pct(avg(rs.filter(r => r[who].prefRate !== null), r => r[who].prefRate)).padStart(6)}  streak>3 days ${f2(avg(rs, r => r[who].fatigueDays / WEEKS)).padStart(5)}/wk  flips ${f2(avg(rs, r => r[who].flips / WEEKS))}/wk  uncert h/wk ${f2(avg(rs, r => r[who].uncert / WEEKS))}  extra h/wk ${f2(avg(rs, r => r[who].over / WEEKS))}`);
for (const [name, test] of buckets) {
  const rs = results.filter(test);
  if (!rs.length) continue;
  console.log(`\n${name}: ${rs.length} scenarios`);
  row('engine', rs, 'engine'); row('naive', rs, 'naive');
}
const wanted = results.reduce((s, r) => s + r.engine.wanted, 0), honored = results.reduce((s, r) => s + r.engine.honoredPlan, 0);
const g = (rs, k) => f2(avg(rs.filter(r => r.engine.groups[k] !== null), r => r.engine.groups[k]));
const staffed = results.filter(r => r.sc.ratio >= 1.1);
console.log(`\nshare of contracted hours actually scheduled, engine, scenarios at 1.1x and up: overall ${f2(avg(staffed, r => r.engine.meanU))}  part-time ${g(staffed, 'part')}  full-time ${g(staffed, 'full')}  night-preferring ${g(staffed, 'night')}  others ${g(staffed, 'day')}  not certified ${g(staffed, 'uncert')}`);
const under = results.filter(r => r.sc.ratio < 0.9);
console.log(`longest run of consecutive days, engine: understaffed max ${Math.max(...under.map(r => r.engine.maxStreak))}, median ${under.map(r => r.engine.maxStreak).sort((a, b) => a - b)[Math.floor(under.length / 2)]}; everyone else max ${Math.max(...results.filter(r => r.sc.ratio >= 0.9).map(r => r.engine.maxStreak))}`);
console.log(`\napproved shift requests honored: ${honored}/${wanted} (${pct(honored / wanted)})`);
console.log(`slowest single auto-fill: ${Math.max(...results.map(r => r.engine.ms)).toFixed(0)} ms, median ${results.map(r => r.engine.ms).sort((a, b) => a - b)[Math.floor(N / 2)].toFixed(0)} ms`);
const co = k => results.reduce((s, r) => s + r.co[k], 0);
console.log(`call-offs: ${co('covered')}/${co('total')} covered by the top-ranked replacement (${co('overtime')} into overtime, ${co('overCap')} over the weekly cap); ${co('nobody')} had no eligible replacement`);
const staffedCo = k => results.filter(r => r.sc.ratio >= 0.9).reduce((s, r) => s + r.co[k], 0);
console.log(`  of those, units at 0.9x and up: ${staffedCo('covered')}/${staffedCo('total')} covered, ${staffedCo('overtime')} into overtime`);
const reasons = {}; for (const r of results) for (const [k, v] of Object.entries(r.reasons)) reasons[k] = (reasons[k] || 0) + v;
console.log('requests not honored, by cause:', JSON.stringify(reasons));
const worse = results.filter(r => r.engine.short - r.co.lostHours > r.naive.short);
console.log(`scenarios where the engine planned fewer covered hours than the naive fill (call-off losses excluded): ${worse.length}${worse.length ? '  seeds ' + worse.map(r => `${r.sc.seed}(${r.engine.short} vs ${r.naive.short})`).join(', ') : ''}`);
