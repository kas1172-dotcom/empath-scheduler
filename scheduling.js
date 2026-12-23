/* Scheduling and equity rules for the EMPATH staffing demonstration.
   Pure and dependency-free: every function takes plain data and returns plain data, so the same
   code runs in the browser and under `node --test`. Nothing here reads or writes application state.

   Three things live here:
   1. equityLedger  – how much undesirable work each nurse has carried, per FTE, with recency decay.
   2. autoFill      – closes coverage gaps by minimizing one explicit objective (below), then improves
                      the result with a local search over moves and swaps.
   3. rankReplacements – the same objective, applied to "who should cover this call-off".

   The objective, summed over the nurses in the pool for the week being planned:
     load        FTE-weighted squared share of contracted hours (nudged by the last four weeks), so
                 hours level out in proportion to FTE and the odd extra shift rotates
     overTarget  hours past the contracted target
     overtime    hours past the overtime threshold
     equity      variance of projected equity scores, so burdensome shifts go to whoever has carried least
     preference  shifts that miss a stated start preference (approved shift requests are placed first)
     fatigue     consecutive days past the limit, and quick day/night turnarounds
     cert        hours staffed with nobody crisis-certified on
   Hard rules (time off, rest, overlap, shift-type lock, one manager at a time, days in a row, weekly
   cap) are never
   traded against the objective: a candidate who breaks one is not considered at all. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EmPATHScheduling = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const DAY = 86400000;
  const dayNum = iso => Math.round(Date.parse(iso + 'T00:00:00Z') / DAY);
  const isoOf = n => new Date(n * DAY).toISOString().slice(0, 10);
  const addDays = (iso, n) => isoOf(dayNum(iso) + n);
  const dowOf = n => (((n + 4) % 7) + 7) % 7; // 0 = Sunday; day 0 (1970-01-01) was a Thursday
  const isNightHour = h => h >= 19 || h < 7;
  const bandOfStart = h => (isNightHour(h) ? 'night' : 'day');
  const hourGap = (a, b) => { const d = Math.abs(a - b) % 24; return Math.min(d, 24 - d); };
  const classOf = n => (n && n.role === 'Aide' ? 'aide' : 'nurse');
  const fteOf = n => Math.max(Number(n.fte) || 0, 0.1);

  const DEFAULT_RULES = {
    equity: {
      night: 1.0,        // points per 12 night hours (7p–7a)
      nightByChoice: 0,  // the same hours for a nurse who asked for nights: by default not a burden at all
      weekend: 1.5,      // points per 12 hours worked on a Saturday or Sunday
      holiday: 2.5,      // points per 12 hours worked on a holiday (replaces the weekend weight, never stacks with it)
      ptoDenied: 1.5,    // per denied PTO request
      prefDenied: 1.0,   // per denied day-off or desired-shift request
      prefHonored: -0.5, // per approved day-off or desired-shift request
      ptoApproved: 0,    // approved PTO is an earned benefit, so by default using it costs nothing
      halfLifeWeeks: 8,  // an event this old counts half; 0 turns decay off
      windowWeeks: 26    // events older than this are dropped entirely
    },
    limits: { minRestHours: 10, weeklyCapHours: 60, maxConsecutiveDays: 3, maxStreakDays: 6, hoursPerFTE: 36, overtimeHours: 40 },
    weights: { load: 10, overTarget: 4, overtime: 10, equity: 1, preference: 3, desired: 6, fatigue: 3, flip: 1.5, cert: 30 },
    search: { restarts: 6, polish: 3 },
    shiftLengths: [8, 12]
  };
  function mergeRules(custom) {
    const out = JSON.parse(JSON.stringify(DEFAULT_RULES));
    if (!custom) return out;
    for (const group of ['equity', 'limits', 'weights', 'search']) {
      for (const key of Object.keys(out[group])) {
        const v = custom[group] && custom[group][key];
        if (Number.isFinite(v)) out[group][key] = v;
      }
    }
    if (Array.isArray(custom.shiftLengths) && custom.shiftLengths.length) {
      out.shiftLengths = custom.shiftLengths.filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    }
    return out;
  }

  /* ---------- burden: how undesirable is a shift, counted by the hour ---------- */
  // A nurse "chose nights" when they are nights-only or every start time they asked for is a night start.
  function choseNights(n) {
    if (!n) return false;
    if (n.shiftType === 'night') return true;
    const prefs = Array.isArray(n.prefs) ? n.prefs : (n.pref != null ? [n.pref] : []);
    return n.shiftType !== 'day' && prefs.length > 0 && prefs.every(isNightHour);
  }
  function shiftBurden(a, holidayDays, eq, byChoice) {
    const nightWeight = byChoice ? eq.nightByChoice : eq.night;
    let night = 0, weekend = 0, holiday = 0;
    const base = dayNum(a.date) * 24 + a.start;
    for (let o = 0; o < a.duration; o++) {
      const frac = Math.min(1, a.duration - o), t = base + o, d = Math.floor(t / 24), h = t % 24, dow = dowOf(d);
      if (isNightHour(h)) night += frac * nightWeight;
      if (holidayDays.has(d)) holiday += frac * eq.holiday;
      else if (dow === 0 || dow === 6) weekend += frac * eq.weekend;
    }
    night /= 12; weekend /= 12; holiday /= 12;
    return { night, weekend, holiday, total: night + weekend + holiday };
  }

  /* ---------- equity ledger ---------- */
  // score = (decayed shift burden ÷ FTE) + decayed request points + carry-in.
  // Dividing by FTE makes the fairness target "burden in proportion to contracted hours": a 0.5 FTE
  // nurse who works half as many weekends as a full-timer has carried the same share, not half.
  // Request events are per person, not per hour worked, so they are not divided by FTE.
  function equityLedger(input) {
    const rules = mergeRules(input.rules), eq = rules.equity;
    const asOf = dayNum(input.asOf);
    const holidayDays = new Set((input.holidays || []).map(dayNum));
    const windowDays = eq.windowWeeks > 0 ? eq.windowWeeks * 7 : Infinity;
    const decay = d => (eq.halfLifeWeeks > 0 ? Math.pow(0.5, Math.max(0, asOf - d) / 7 / eq.halfLifeWeeks) : 1);
    const byId = {}, chose = new Set();
    for (const n of input.nurses) {
      if (classOf(n) !== 'nurse') continue;
      if (choseNights(n)) chose.add(n.id);
      byId[n.id] = { id: n.id, fte: fteOf(n), night: 0, weekend: 0, holiday: 0, shifts: 0,
        denied: 0, honored: 0, requestPoints: 0, carryIn: Number(n.carryIn) || 0 };
    }
    // A shift the nurse asked for, and was granted, is not something the unit imposed on them.
    const asked = new Map();
    for (const r of input.requests || []) {
      if (r.type === 'Desired shift' && r.status === 'approved' && Number.isFinite(r.start)) asked.set(r.nurseId + '|' + dayNum(r.date), r.start);
    }
    for (const a of input.assignments || []) {
      const row = byId[a.nurseId];
      if (!row || !(a.duration > 0)) continue;
      const d = dayNum(a.date);
      if (d > asOf || asOf - d > windowDays) continue;
      const want = asked.get(a.nurseId + '|' + d);
      if (want !== undefined && hourGap(want, a.start) <= 2) continue;
      const b = shiftBurden(a, holidayDays, eq, chose.has(a.nurseId)), k = decay(d);
      row.nightsByChoice = chose.has(a.nurseId);
      row.night += b.night * k; row.weekend += b.weekend * k; row.holiday += b.holiday * k;
      if (b.total > 0) row.shifts++;
    }
    for (const r of input.requests || []) {
      const row = byId[r.nurseId];
      if (!row || (r.status !== 'approved' && r.status !== 'denied')) continue;
      const d = dayNum(r.date);
      if (asOf - d > windowDays) continue;
      const isPTO = r.type === 'PTO';
      const pts = r.status === 'denied' ? (isPTO ? eq.ptoDenied : eq.prefDenied) : (isPTO ? eq.ptoApproved : eq.prefHonored);
      if (r.status === 'denied') row.denied++; else row.honored++;
      row.requestPoints += pts * decay(d);
    }
    const rows = Object.values(byId);
    for (const row of rows) {
      row.shiftPoints = row.night + row.weekend + row.holiday;
      row.perFTE = row.shiftPoints / row.fte;
      row.score = row.perFTE + row.requestPoints + row.carryIn;
    }
    const mean = rows.length ? rows.reduce((s, r) => s + r.score, 0) / rows.length : 0;
    const sd = rows.length ? Math.sqrt(rows.reduce((s, r) => s + (r.score - mean) * (r.score - mean), 0) / rows.length) : 0;
    const scores = rows.map(r => r.score);
    return { byId, mean, sd, min: rows.length ? Math.min(...scores) : 0, max: rows.length ? Math.max(...scores) : 0 };
  }

  /* ---------- planning context for one week and one staff pool ---------- */
  function makeContext(input, pool) {
    const rules = mergeRules(input.rules);
    if (Number.isFinite(input.otThreshold)) rules.limits.overtimeHours = input.otThreshold;
    const w0 = dayNum(input.weekStart);
    const staff = (input.nurses || []).filter(n => classOf(n) === pool);
    const byId = new Map((input.nurses || []).map(n => [n.id, n]));
    const holidayDays = new Set((input.holidays || []).map(dayNum));
    const timeOff = new Set(), desired = new Map();
    for (const r of input.requests || []) {
      if (r.status !== 'approved') continue;
      const key = r.nurseId + '|' + dayNum(r.date);
      if (r.type === 'PTO' || r.type === 'Off') timeOff.add(key);
      else if (r.type === 'Desired shift' && Number.isFinite(r.start)) desired.set(key, { start: r.start, dur: r.duration > 0 ? r.duration : 12 });
    }
    // Most common start hour over the four weeks before this one: the nurse's actual recent pattern.
    const typical = new Map(), counts = new Map();
    for (const a of input.assignments || []) {
      const d = dayNum(a.date);
      if (d >= w0 || d < w0 - 28) continue;
      const k = a.nurseId + '|' + a.start;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    for (const [k, c] of counts) {
      const [id, start] = k.split('|');
      const cur = typical.get(id);
      if (!cur || c > cur.c) typical.set(id, { start: Number(start), c });
    }
    const shifts = [];
    for (const a of input.assignments || []) {
      const n = byId.get(a.nurseId);
      if (!n || classOf(n) !== pool || !(a.duration > 0)) continue;
      const d = dayNum(a.date);
      if (d < w0 - 8 || d > w0 + 7) continue;
      const s = d * 24 + a.start;
      shifts.push({ id: a.id, nurseId: a.nurseId, d, start: a.start, dur: a.duration, s, e: s + a.duration });
    }
    const ledger = pool === 'nurse'
      ? equityLedger({ nurses: input.nurses, assignments: input.assignments, requests: input.requests,
          holidays: input.holidays, rules, asOf: isoOf(w0 - 1) })
      : { byId: {}, mean: 0, sd: 0 };
    // How each person's hours over the previous four weeks compare with the pool, as a share of
    // contract. Carried into this week's load term so that when hours cannot divide evenly, the
    // extra shift rotates instead of landing on the same people every week.
    const priorDev = new Map();
    {
      const hrs = new Map(staff.map(n => [n.id, 0]));
      let any = false;
      for (const a of input.assignments || []) {
        const d = dayNum(a.date);
        if (d >= w0 || d < w0 - 28 || !hrs.has(a.nurseId)) continue;
        hrs.set(a.nurseId, hrs.get(a.nurseId) + a.duration); any = true;
      }
      if (any && staff.length) {
        const ratio = staff.map(n => hrs.get(n.id) / (4 * fteOf(n) * rules.limits.hoursPerFTE));
        const mean = ratio.reduce((x, y) => x + y, 0) / ratio.length;
        staff.forEach((n, i) => priorDev.set(n.id, ratio[i] - mean));
      }
    }
    const req = input.requirement || { day: 2, night: 1, floor: 1 };
    const requiredAt = h => Math.max(h >= 7 && h < 19 ? req.day : req.night, req.floor || 0);
    return { rules, pool, w0, staff, byId, holidayDays, timeOff, desired, typical, shifts, ledger, requiredAt, priorDev };
  }
  const inWeek = (ctx, d) => d >= ctx.w0 && d <= ctx.w0 + 6;
  function hoursInWeek(ctx, nurseId) {
    let h = 0;
    for (const s of ctx.shifts) if (s.nurseId === nurseId && inWeek(ctx, s.d)) h += s.dur;
    return h;
  }
  function burdenOf(ctx, s) {
    const want = ctx.desired.get(s.nurseId + '|' + s.d);
    if (want !== undefined && hourGap(want.start, s.start) <= 2) return { night: 0, weekend: 0, holiday: 0, total: 0 };
    return shiftBurden({ date: isoOf(s.d), start: s.start, duration: s.dur }, ctx.holidayDays, ctx.rules.equity, choseNights(ctx.byId.get(s.nurseId)));
  }
  function prefKind(ctx, n, s) {
    const want = ctx.desired.get(n.id + '|' + s.d);
    if (want !== undefined && hourGap(want.start, s.start) <= 2) return 'desired';
    const prefs = Array.isArray(n.prefs) ? n.prefs : (n.pref != null ? [n.pref] : []);
    if (prefs.some(p => hourGap(p, s.start) <= 2)) return 'standing';
    const typ = ctx.typical.get(n.id);
    if (typ && hourGap(typ.start, s.start) <= 2) return 'pattern';
    return prefs.length || typ ? 'mismatch' : 'none';
  }
  function prefCost(ctx, n, s) {
    const w = ctx.rules.weights, kind = prefKind(ctx, n, s);
    if (kind === 'desired') return -w.desired;
    if (kind === 'pattern') return 0.5 * w.preference; // matches what they have been working, not what they asked for
    if (kind === 'mismatch') return w.preference;
    return 0;
  }

  /* ---------- hard rules ---------- */
  // Returns null when nurse n may take shift s, otherwise the name of the rule that blocks it.
  function conflict(ctx, n, s, exclude, opts) {
    if (classOf(n) !== ctx.pool) return 'role';
    const lock = n.shiftType === 'day' || n.shiftType === 'night' ? n.shiftType : null;
    if (lock && lock !== bandOfStart(s.start)) return 'lock';
    if (ctx.timeOff.has(n.id + '|' + s.d)) return 'timeoff';
    const minRest = ctx.rules.limits.minRestHours;
    let hours = 0;
    const days = new Set([s.d]);
    for (const o of ctx.shifts) {
      if (exclude && exclude.has(o.id)) continue;
      if (o.nurseId === n.id) {
        days.add(o.d);
        if (s.s < o.e && o.s < s.e) return 'overlap';
        const gap = s.s >= o.e ? s.s - o.e : o.s - s.e;
        if (gap < minRest) return 'rest';
        if (inWeek(ctx, o.d)) hours += o.dur;
      } else if (n.role === 'Manager' && s.s < o.e && o.s < s.e) {
        const other = ctx.byId.get(o.nurseId);
        if (other && other.role === 'Manager') return 'manager';
      }
    }
    // Days worked in a row, counting this one. Never relaxed, even when the unit would otherwise be short.
    let streak = 1;
    for (let d = s.d - 1; days.has(d); d--) streak++;
    for (let d = s.d + 1; days.has(d); d++) streak++;
    if (streak > ctx.rules.limits.maxStreakDays) return 'streak';
    if (!(opts && opts.ignoreCap) && inWeek(ctx, s.d) && hours + s.dur > ctx.rules.limits.weeklyCapHours) return 'cap';
    return null;
  }

  /* ---------- the objective ---------- */
  // The per-nurse part of the objective depends only on that nurse's own shifts, so it is cached
  // against the list of shift ids they hold. A trial move changes one or two nurses; everyone else
  // is read back from the cache, which is what makes the search affordable.
  function nurseCost(ctx, n, list) {
    const { rules, w0 } = ctx, w = rules.weights, L = rules.limits;
    list.sort((x, y) => x.s - y.s);
    const fte = fteOf(n), target = fte * L.hoursPerFTE;
    let cost = 0, H = 0, burden = 0;
    const worked = new Set();
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      worked.add(s.d);
      if (inWeek(ctx, s.d)) {
        H += s.dur;
        cost += prefCost(ctx, n, s);
        if (ctx.pool === 'nurse') burden += burdenOf(ctx, s).total;
      }
      const prev = list[i - 1];
      if (prev && s.s - prev.e < 24 && bandOfStart(prev.start) !== bandOfStart(s.start) && (inWeek(ctx, s.d) || inWeek(ctx, prev.d))) cost += w.flip;
    }
    cost += w.load * fte * Math.pow(H / target + 0.5 * (ctx.priorDev.get(n.id) || 0), 2);
    cost += w.overTarget * Math.max(0, H - target) / 12;
    cost += w.overtime * Math.max(0, H - L.overtimeHours) / 12;
    cost += 50 * Math.max(0, H - L.weeklyCapHours) / 12;
    // Runs of consecutive worked days that reach into this week.
    let run = 0, touches = false;
    for (let d = w0 - 8; d <= w0 + 9; d++) {
      if (worked.has(d)) { run++; if (inWeek(ctx, d)) touches = true; }
      else { if (touches && run > L.maxConsecutiveDays) cost += w.fatigue * (run - L.maxConsecutiveDays); run = 0; touches = false; }
    }
    const base = ctx.ledger.byId[n.id];
    return { cost, score: (base ? base.score : 0) + burden / fte };
  }
  function objective(ctx) {
    const { rules, w0 } = ctx, w = rules.weights;
    if (!ctx.cache) ctx.cache = new Map();
    const mine = new Map(ctx.staff.map(n => [n.id, []]));
    for (const s of ctx.shifts) { const list = mine.get(s.nurseId); if (list) list.push(s); }
    let total = 0;
    const scores = [];
    for (const n of ctx.staff) {
      const list = mine.get(n.id);
      let sig = '';
      for (const s of list) sig += s.id + ',';
      let hit = ctx.cache.get(n.id);
      if (!hit || hit.sig !== sig) { hit = nurseCost(ctx, n, list); hit.sig = sig; ctx.cache.set(n.id, hit); }
      total += hit.cost;
      if (ctx.pool === 'nurse') scores.push(hit.score);
    }
    if (scores.length) {
      const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
      total += w.equity * scores.reduce((a, s) => a + (s - mean) * (s - mean), 0);
    }
    if (ctx.pool === 'nurse' && w.cert > 0) {
      const any = new Uint8Array(168), cert = new Uint8Array(168);
      for (const s of ctx.shifts) {
        const n = ctx.byId.get(s.nurseId);
        for (let t = Math.max(s.s, w0 * 24); t < Math.min(s.e, (w0 + 7) * 24); t++) {
          any[t - w0 * 24] = 1;
          if (n && n.cert) cert[t - w0 * 24] = 1;
        }
      }
      let uncert = 0;
      for (let i = 0; i < 168; i++) if (any[i] && !cert[i]) uncert++;
      total += w.cert * uncert / 12;
    }
    return total;
  }

  /* ---------- coverage ---------- */
  function coverageArray(ctx) {
    const cov = new Int16Array(168);
    for (const s of ctx.shifts) {
      for (let t = Math.max(Math.floor(s.s), ctx.w0 * 24); t < Math.min(s.e, (ctx.w0 + 7) * 24); t++) cov[t - ctx.w0 * 24]++;
    }
    return cov;
  }
  function countShort(ctx) {
    const cov = coverageArray(ctx);
    let n = 0;
    for (let i = 0; i < 168; i++) if (cov[i] < ctx.requiredAt(i % 24)) n++;
    return n;
  }
  function shortHours(input) { return countShort(makeContext(input, 'nurse')); }

  /* ---------- auto-fill ---------- */
  // Several plans are built and the best kept: hardest-first (fairest when staffing is comfortable),
  // chronological (packs shifts back to back, so it covers more when the roster is thin), and a few
  // seeded randomized restarts, which escape the local optimum a single greedy pass settles into.
  // Fewer short hours always wins, then fewer cap overrides, then the lower objective. The random
  // stream is seeded from the week, so the same inputs always give the same plan.
  function seeded(text) {
    let a = 2166136261;
    for (let i = 0; i < text.length; i++) a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  }
  function autoFill(input) {
    const better = (a, b) => a.shortAfter !== b.shortAfter ? a.shortAfter < b.shortAfter
      : a.capOverrides !== b.capOverrides ? a.capOverrides < b.capOverrides : a.objective < b.objective - 1e-9;
    // Small rosters are the hardest to cover and the cheapest to search, so they get more restarts.
    const pool = (input.nurses || []).filter(n => classOf(n) === 'nurse').length || 1;
    const search = mergeRules(input.rules).search;
    const restarts = Number.isFinite(input.restarts) ? input.restarts : Math.max(search.restarts, Math.min(4 * search.restarts, Math.round(16 * search.restarts / pool)));
    const rand = seeded(input.weekStart + '|' + (input.nurses || []).length);
    const drafts = [fillOnce(input, true), fillOnce(input, false)];
    for (let k = 0; k < restarts; k++) drafts.push(fillOnce(input, false, rand));
    // Building a draft is cheap; polishing one with the local search is not. Only the most
    // promising drafts are polished.
    const rank = (a, b) => a.short - b.short || a.capOverrides - b.capOverrides || a.objective - b.objective;
    let best = null;
    for (const draft of drafts.sort(rank).slice(0, search.polish)) {
      const plan = draft.finish();
      if (!best || better(plan, best)) best = plan;
    }
    return best;
  }
  function fillOnce(input, hardestFirst, rand) {
    const ctx = makeContext(input, 'nurse');
    const { w0, rules } = ctx, eq = rules.equity;
    const prefix = input.idPrefix || 'auto-' + input.weekStart + '-';
    const shortBefore = countShort(ctx);
    // Live coverage over the planning horizon: the week itself plus the first seven hours of the
    // following Monday, so the last night shift of the week is planned as one whole shift.
    const B = w0 * 24, HORIZON = 7 * 24 + 7;
    const cov = new Int16Array(HORIZON);
    const bump = (s, by) => { for (let t = Math.max(s.s, B); t < Math.min(s.e, B + HORIZON); t++) cov[t - B] += by; };
    for (const s of ctx.shifts) bump(s, 1);

    // Day (7a–7p) and night (7p–7a) bands, including the Sunday night before the week, which covers
    // Monday's small hours. Hardest bands go first, while everyone's week is still open, so the most
    // contested shifts are not left to whoever happens to be free at the end.
    const bands = [];
    for (let di = -1; di <= 6; di++) {
      for (const start of [7, 19]) {
        if (di === -1 && start === 7) continue;
        const cells = [];
        let weight = 0;
        for (let h = 0; h < 12; h++) {
          const t = (w0 + di) * 24 + start + h;
          const d = Math.floor(t / 24), hour = t % 24, dow = dowOf(d);
          cells.push(t);
          weight += (isNightHour(hour) ? eq.night : 0) + (ctx.holidayDays.has(d) ? eq.holiday : (dow === 0 || dow === 6 ? eq.weekend : 0));
        }
        bands.push({ cells, weight, order: bands.length });
      }
    }
    if (rand) { for (let i = bands.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [bands[i], bands[j]] = [bands[j], bands[i]]; } }
    else if (hardestFirst) bands.sort((a, b) => b.weight - a.weight || a.order - b.order);

    const added = [];
    let capOverrides = 0, seq = 0;
    const lengths = rules.shiftLengths;

    // Approved shift requests are a decision the manager already made, so they are placed first and
    // pinned: as long as the unit is short somewhere in that window and no hard rule is broken, the
    // nurse who asked gets it, and the search below may not move it.
    for (const [key, want] of ctx.desired) {
      const [id, dStr] = key.split('|'), d = Number(dStr), n = ctx.byId.get(id);
      if (!n || classOf(n) !== 'nurse' || d < w0 || d > w0 + 6) continue;
      if (ctx.shifts.some(o => o.nurseId === id && o.d === d)) continue;
      const s0 = d * 24 + want.start;
      const cand = { id: prefix + (seq++), nurseId: id, d, start: want.start, dur: want.dur, s: s0, e: s0 + want.dur, pinned: true };
      let needed = false;
      for (let t = Math.max(s0, B); t < Math.min(cand.e, B + HORIZON); t++) if (cov[t - B] < ctx.requiredAt(t % 24)) needed = true;
      if (!needed || conflict(ctx, n, cand, null)) continue;
      ctx.shifts.push(cand); bump(cand, 1); added.push(cand);
    }
    for (const band of bands) {
      const cells = band.cells;
      const deficit = i => (cells[i] < B ? 0 : ctx.requiredAt(cells[i] % 24) - cov[cells[i] - B]);
      for (let guard = 0; guard < 24; guard++) {
        let worst = -1, worstDef = 0;
        for (let i = 0; i < cells.length; i++) { const def = deficit(i); if (def > worstDef) { worstDef = def; worst = i; } }
        if (worst === -1) break;
        let lo = worst, hi = worst;
        while (lo > 0 && deficit(lo - 1) > 0) lo--;
        while (hi < cells.length - 1 && deficit(hi + 1) > 0) hi++;
        const gap = hi - lo + 1;
        const span = Math.min(lengths.find(len => len >= gap) || lengths[lengths.length - 1], cells.length);
        const startT = cells[Math.max(0, Math.min(lo, cells.length - span))];
        const cand = { id: prefix + (seq++), nurseId: null, d: Math.floor(startT / 24), start: startT % 24, dur: span, s: startT, e: startT + span };

        let eligible = ctx.staff.filter(n => !conflict(ctx, n, cand, null));
        let overCap = false;
        if (!eligible.length) {
          // Nobody is free under the weekly cap. Rather than leave the unit short, allow the cap to be
          // crossed for this one shift and report it, so a person reviews it.
          eligible = ctx.staff.filter(n => !conflict(ctx, n, cand, null, { ignoreCap: true }));
          overCap = eligible.length > 0;
        }
        if (!eligible.length) break; // nobody can take this gap; the summary reports the hours left short
        let best = null, bestCost = Infinity;
        ctx.shifts.push(cand);
        const ranked = [];
        for (const n of eligible) {
          cand.nurseId = n.id;
          const cost = objective(ctx);
          const tie = ctx.ledger.byId[n.id] ? ctx.ledger.byId[n.id].score : 0;
          ranked.push({ n, tie, cost });
          if (cost < bestCost - 1e-9 || (Math.abs(cost - bestCost) <= 1e-9 && best && tie < best.tie)) { best = { n, tie }; bestCost = cost; }
        }
        // A randomized restart takes one of the few cheapest candidates instead of always the cheapest.
        if (rand) { ranked.sort((x, y) => x.cost - y.cost); best = ranked[Math.floor(rand() * Math.min(input.grasp || 3, ranked.length))]; }
        cand.nurseId = best.n.id;
        cand.overCap = overCap;
        if (overCap) capOverrides++;
        bump(cand, 1);
        added.push(cand);
      }
    }

    const finish = () => {
    // Local search. The greedy pass commits to one shift at a time and cannot see what it will need
    // later; moving a shift to another nurse, or swapping two, often lowers the objective afterward.
    // Only shifts added in this run may move. Hand-placed shifts are never touched.
    let moves = 0;
    for (let iter = 0; iter < 80 && added.length; iter++) {
      const base = objective(ctx);
      let gain = 1e-6, apply = null;
      for (const A of added) {
        if (A.pinned) continue;
        const holder = A.nurseId, exA = new Set([A.id]);
        for (const n of ctx.staff) {
          if (n.id === holder || conflict(ctx, n, A, exA)) continue;
          A.nurseId = n.id;
          const g = base - objective(ctx);
          A.nurseId = holder;
          if (g > gain) { gain = g; apply = [[A, n.id]]; }
        }
      }
      for (let i = 0; i < added.length; i++) {
        for (let j = i + 1; j < added.length; j++) {
          const A = added[i], B = added[j];
          if (A.nurseId === B.nurseId || A.pinned || B.pinned) continue;
          const nA = ctx.byId.get(A.nurseId), nB = ctx.byId.get(B.nurseId), ex = new Set([A.id, B.id]);
          if (conflict(ctx, nA, B, ex) || conflict(ctx, nB, A, ex)) continue;
          A.nurseId = nB.id; B.nurseId = nA.id;
          const g = base - objective(ctx);
          A.nurseId = nA.id; B.nurseId = nB.id;
          if (g > gain) { gain = g; apply = [[A, nB.id], [B, nA.id]]; }
        }
      }
      if (!apply) break;
      for (const [s, id] of apply) s.nurseId = id;
      moves++;
    }

    const mean = ctx.ledger.mean;
    const result = added.map(s => {
      const n = ctx.byId.get(s.nurseId), fte = fteOf(n), b = burdenOf(ctx, s);
      const base = ctx.ledger.byId[n.id] ? ctx.ledger.byId[n.id].score : 0;
      const ex = new Set([s.id]);
      let certOthers = false;
      for (const o of ctx.shifts) {
        if (o.id === s.id || !(o.s < s.e && s.s < o.e)) continue;
        const other = ctx.byId.get(o.nurseId);
        if (other && other.cert) certOthers = true;
      }
      return { id: s.id, nurseId: s.nurseId, date: isoOf(s.d), start: s.start, duration: s.dur, auto: true,
        why: { hoursAfter: hoursInWeek(ctx, n.id), target: Math.round(fte * rules.limits.hoursPerFTE * 10) / 10,
          burden: Math.round(b.total * 100) / 100, equityDelta: Math.round((base - mean) * 100) / 100,
          pref: prefKind(ctx, n, s), soleCert: !!n.cert && !certOthers, overCap: !!s.overCap,
          alternatives: ctx.staff.filter(m => m.id !== n.id && !conflict(ctx, m, s, ex)).length } };
    });
    return { added: result, shortBefore, shortAfter: countShort(ctx), capOverrides, moves, objective: objective(ctx), uncovered: explainGaps(ctx) };
    };
    return { short: countShort(ctx), capOverrides, objective: objective(ctx), finish };
  }

  /* ---------- why is an hour still uncovered? ---------- */
  // For every stretch of the week left below the requirement, ask each nurse why they could not take
  // a shift there and tally the rule that stopped them. This turns "3 hours short" into something a
  // manager can act on: approve less time off, relax a lock, or hire.
  function explainGaps(ctx) {
    const cov = coverageArray(ctx), out = [];
    let t = 0;
    while (t < 168) {
      if (cov[t] >= ctx.requiredAt(t % 24)) { t++; continue; }
      let end = t;
      while (end < 168 && cov[end] < ctx.requiredAt(end % 24) && end - t < 12) end++;
      const s0 = ctx.w0 * 24 + t, cand = { id: '?', d: Math.floor(s0 / 24), start: s0 % 24, dur: end - t, s: s0, e: s0 + (end - t) };
      const reasons = {};
      for (const n of ctx.staff) {
        const c = conflict(ctx, n, cand, null) || 'free';
        const label = c === 'cap' ? 'at the weekly hour cap' : c === 'free' ? 'free' : BLOCK_REASONS[c] || c;
        reasons[label] = (reasons[label] || 0) + 1;
      }
      out.push({ date: isoOf(cand.d), start: cand.start, hours: end - t, reasons });
      t = end;
    }
    return out;
  }

  /* ---------- can this roster cover this requirement at all? ---------- */
  // Arithmetic only, no search: weekly hours the requirement asks for against the hours the roster is
  // contracted for, split the ways that actually bind (nights, days, certified single coverage).
  function diagnose(input) {
    const ctx = makeContext(input, 'nurse'), L = ctx.rules.limits;
    let need = 0, nightNeed = 0, dayNeed = 0, single = 0;
    for (let h = 0; h < 24; h++) {
      const r = ctx.requiredAt(h);
      need += r * 7;
      if (isNightHour(h)) nightNeed += r * 7; else dayNeed += r * 7;
      if (r === 1) single += 7;
    }
    const hrs = list => list.reduce((s, n) => s + fteOf(n) * L.hoursPerFTE, 0);
    const staff = ctx.staff;
    return { need, contracted: hrs(staff), hoursPerFTE: L.hoursPerFTE,
      nightNeed, nightCapable: hrs(staff.filter(n => n.shiftType !== 'day')),
      dayNeed, dayCapable: hrs(staff.filter(n => n.shiftType !== 'night')),
      singleCoverageHours: single, certified: hrs(staff.filter(n => n.cert)), certifiedNightCapable: hrs(staff.filter(n => n.cert && n.shiftType !== 'day')),
      singleNightHours: (() => { let x = 0; for (let h = 0; h < 24; h++) if (isNightHour(h) && ctx.requiredAt(h) === 1) x += 7; return x; })(),
      uncertified: staff.filter(n => !n.cert).length, headcount: staff.length };
  }

  /* ---------- call-off replacements ---------- */
  const BLOCK_REASONS = { lock: 'shift-type lock', timeoff: 'approved time off', overlap: 'already on shift',
    rest: 'under minimum rest', streak: 'too many days in a row', manager: 'another manager is on', role: 'different role' };
  function rankReplacements(input) {
    const target = (input.assignments || []).find(a => a.id === input.shiftId);
    const holder = target && (input.nurses || []).find(n => n.id === target.nurseId);
    if (!target || !holder) return { candidates: [], blocked: [] };
    const ctx = makeContext(input, classOf(holder));
    const s = ctx.shifts.find(x => x.id === target.id);
    if (!s) return { candidates: [], blocked: [] };
    const ex = new Set([s.id]), L = ctx.rules.limits;
    const candidates = [], blocked = [];
    for (const n of ctx.staff) {
      if (n.id === holder.id) continue;
      const c = conflict(ctx, n, s, ex, { ignoreCap: true });
      if (c) { blocked.push({ nurseId: n.id, reason: BLOCK_REASONS[c] || c }); continue; }
      s.nurseId = n.id;
      const cost = objective(ctx), hoursAfter = hoursInWeek(ctx, n.id);
      s.nurseId = holder.id;
      const row = ctx.ledger.byId[n.id];
      candidates.push({ nurseId: n.id, cost, hoursAfter, cert: !!n.cert,
        overtime: Math.max(0, hoursAfter - L.overtimeHours), overCap: hoursAfter > L.weeklyCapHours,
        equityScore: row ? row.score : null, equityDelta: row ? row.score - ctx.ledger.mean : null,
        pref: prefKind(ctx, n, s) });
    }
    candidates.sort((a, b) => a.cost - b.cost);
    return { candidates, blocked, burden: ctx.pool === 'nurse' ? burdenOf(ctx, s).total : 0 };
  }

  // For the simulation tool: a fill built in random order with random picks, then the same local
  // search. Comparing many of these against autoFill estimates how much better a plan could exist.
  function randomRestart(input, rand) { return fillOnce(input, false, rand).finish(); }

  return { diagnose, randomRestart, DEFAULT_RULES, mergeRules, addDays, shiftBurden, equityLedger, autoFill, rankReplacements, shortHours, classOf };
});
