const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../scheduling.js');

const WEEK = '2026-12-21'; // a Monday; Friday the 25th is a holiday
const holidays = ['2026-12-25'];
const requirement = { day: 2, night: 1, floor: 1 };
const rn = (i, extra = {}) => ({ id: 'n' + i, name: 'Nurse ' + i, role: 'RN', fte: 1, cert: true, prefs: [7], ...extra });
const roster = () => [
  rn(1, { role: 'Manager', shiftType: 'day' }), rn(2, { role: 'Manager', shiftType: 'day' }), rn(3), rn(4, { fte: 0.5 }),
  rn(5, { prefs: [19], shiftType: 'night' }), rn(6, { prefs: [19] }), rn(7, { prefs: [19] }), rn(8, { cert: false }),
  rn(9, { prefs: [7, 19] }), rn(10, { prefs: [19] }), { id: 'a1', name: 'Aide 1', role: 'Aide', fte: 1 }
];
const abs = a => Date.parse(a.date + 'T00:00:00Z') / 3600000 + a.start;
const dayNumSet = list => new Set(list.map(d => Math.round(Date.parse(d + 'T00:00:00Z') / 86400000)));
const burden = (date, start, duration = 12) => S.shiftBurden({ date, start, duration }, dayNumSet(holidays), S.DEFAULT_RULES.equity).total;

test('burden is counted by the hour: nights, weekends and holidays', () => {
  assert.equal(burden('2026-12-22', 7), 0);                    // Tuesday day
  assert.equal(burden('2026-12-22', 19), 1);                   // Tuesday night
  assert.equal(burden('2026-12-26', 7), 1.5);                  // Saturday day
  assert.equal(burden('2026-12-25', 7), 2.5);                  // holiday day
  assert.ok(Math.abs(burden('2026-12-18', 19) - (1 + 7 / 12 * 1.5)) < 1e-9); // Friday night runs 7 hours into Saturday
  assert.ok(Math.abs(burden('2026-12-20', 19) - (1 + 5 / 12 * 1.5)) < 1e-9); // Sunday night: only 5 weekend hours
});

test('equity score is burden per FTE, so equal shares score equally', () => {
  const nurses = [rn(1), rn(2, { fte: 0.5 })];
  const assignments = [
    { id: 'a', nurseId: 'n1', date: '2026-12-12', start: 7, duration: 12 },
    { id: 'b', nurseId: 'n1', date: '2026-12-13', start: 7, duration: 12 },
    { id: 'c', nurseId: 'n2', date: '2026-12-12', start: 7, duration: 12 }
  ];
  const L = S.equityLedger({ nurses, assignments, requests: [], holidays, asOf: '2026-12-13', rules: { equity: { halfLifeWeeks: 0 } } });
  assert.ok(Math.abs(L.byId.n1.score - L.byId.n2.score) < 1e-9);
  assert.equal(L.byId.n1.shiftPoints, 3);
});

test('older burden decays by half each half-life; requests are scored; approved PTO is free', () => {
  const nurses = [rn(1), rn(2)];
  const assignments = [{ id: 'a', nurseId: 'n1', date: '2026-10-24', start: 7, duration: 12 }]; // Saturday, 8 weeks before
  const requests = [
    { nurseId: 'n2', date: '2026-12-19', type: 'PTO', status: 'denied' },
    { nurseId: 'n2', date: '2026-12-19', type: 'PTO', status: 'approved' },
    { nurseId: 'n2', date: '2026-12-19', type: 'Off', status: 'approved' },
    { nurseId: 'n2', date: '2026-12-19', type: 'Off', status: 'pending' }
  ];
  const L = S.equityLedger({ nurses, assignments, requests, holidays, asOf: '2026-12-19' });
  assert.ok(Math.abs(L.byId.n1.score - 0.75) < 1e-9);
  assert.ok(Math.abs(L.byId.n2.score - (1.5 + 0 - 0.5)) < 1e-9);
});

test('auto-fill covers the week without breaking a hard rule', () => {
  const nurses = roster();
  const requests = [
    { nurseId: 'n3', date: '2026-12-23', type: 'PTO', status: 'approved' },
    { nurseId: 'n6', date: '2026-12-26', type: 'Off', status: 'approved' }
  ];
  const input = { nurses, assignments: [], requests, holidays, requirement, weekStart: WEEK };
  const frozen = JSON.stringify(input);
  const r = S.autoFill(input);
  assert.equal(JSON.stringify(input), frozen, 'inputs are not mutated');
  assert.equal(r.shortAfter, 0);
  assert.equal(r.capOverrides, 0);
  const byId = new Map(nurses.map(n => [n.id, n]));
  for (const a of r.added) {
    const n = byId.get(a.nurseId);
    assert.notEqual(n.role, 'Aide', 'aides are never auto-assigned');
    const band = a.start >= 19 || a.start < 7 ? 'night' : 'day';
    if (n.shiftType) assert.equal(band, n.shiftType, 'shift-type lock');
    assert.ok(!requests.some(q => q.nurseId === a.nurseId && q.date === a.date), 'approved time off');
  }
  for (const n of nurses) {
    const mine = r.added.filter(a => a.nurseId === n.id).sort((x, y) => abs(x) - abs(y));
    for (let i = 1; i < mine.length; i++) assert.ok(abs(mine[i]) - (abs(mine[i - 1]) + mine[i - 1].duration) >= 10, 'ten hours of rest');
    assert.ok(mine.reduce((s, a) => s + a.duration, 0) <= 60, 'weekly cap');
  }
  const managers = r.added.filter(a => byId.get(a.nurseId).role === 'Manager');
  for (const a of managers) for (const b of managers) {
    if (a === b || a.nurseId === b.nurseId) continue;
    assert.ok(abs(a) + a.duration <= abs(b) || abs(b) + b.duration <= abs(a), 'one manager at a time');
  }
});

test('auto-fill is deterministic and leaves hand-placed shifts alone', () => {
  const nurses = roster();
  const manual = [{ id: 'm1', nurseId: 'n3', date: '2026-12-22', start: 7, duration: 12 }];
  const input = { nurses, assignments: manual, requests: [], holidays, requirement, weekStart: WEEK };
  const a = S.autoFill(input), b = S.autoFill(input);
  assert.deepEqual(a.added, b.added);
  assert.ok(!a.added.some(x => x.id === 'm1'));
  const tuesdayDay = a.added.filter(x => x.date === '2026-12-22' && x.start === 7);
  assert.equal(tuesdayDay.length, 1, 'only the remaining day slot is filled');
});

test('hours follow FTE', () => {
  const r = S.autoFill({ nurses: roster(), assignments: [], requests: [], holidays, requirement, weekStart: WEEK });
  const hours = id => r.added.filter(a => a.nurseId === id).reduce((s, a) => s + a.duration, 0);
  assert.ok(hours('n4') < hours('n3'), 'a 0.5 FTE nurse is scheduled for fewer hours than a full-timer');
  assert.ok(hours('n4') <= 24);
});

test('the nurse who has carried the most is spared the burdensome shifts', () => {
  const nurses = [rn(1), rn(2), rn(3), rn(4, { carryIn: 12 }), rn(5), rn(6)].map(n => ({ ...n, prefs: [7, 19] }));
  const r = S.autoFill({ nurses, assignments: [], requests: [], holidays, requirement, weekStart: WEEK });
  const carried = id => r.added.filter(a => a.nurseId === id).reduce((s, a) => s + a.why.burden, 0);
  const others = ['n1', 'n2', 'n3', 'n5', 'n6'].map(carried);
  assert.ok(carried('n4') <= Math.min(...others), 'lowest burden this week goes to the highest standing score');
});

test('an approved desired shift is honored when the slot is open', () => {
  const requests = [{ nurseId: 'n3', date: '2026-12-24', type: 'Desired shift', start: 19, duration: 12, status: 'approved' }];
  const r = S.autoFill({ nurses: roster(), assignments: [], requests, holidays, requirement, weekStart: WEEK });
  const got = r.added.find(a => a.date === '2026-12-24' && a.start === 19);
  assert.equal(got.nurseId, 'n3');
  assert.equal(got.why.pref, 'desired');
});

test('a shift the nurse asked for is not scored as burden', () => {
  const nurses = [rn(1), rn(2)];
  const assignments = [
    { id: 'a', nurseId: 'n1', date: '2026-12-19', start: 19, duration: 12 },
    { id: 'b', nurseId: 'n2', date: '2026-12-19', start: 19, duration: 12 }
  ];
  const requests = [{ nurseId: 'n1', date: '2026-12-19', type: 'Desired shift', start: 19, duration: 12, status: 'approved' }];
  const L = S.equityLedger({ nurses, assignments, requests, holidays, asOf: '2026-12-20', rules: { equity: { prefHonored: 0 } } });
  assert.equal(L.byId.n1.score, 0);
  assert.ok(L.byId.n2.score > 2);
});

test('nights are not scored for a nurse who chose nights', () => {
  const nurses = [rn(1, { shiftType: 'night', prefs: [19] }), rn(2)];
  const assignments = ['n1', 'n2'].map(id => ({ id, nurseId: id, date: '2026-12-15', start: 19, duration: 12 }));
  const L = S.equityLedger({ nurses, assignments, requests: [], holidays, asOf: '2026-12-16' });
  assert.equal(L.byId.n1.score, 0);
  assert.ok(L.byId.n2.score > 0.9);
});

test('the weekly cap is only crossed when nobody else can cover, and it is reported', () => {
  const nurses = [rn(1, { prefs: [7, 19] }), rn(2, { prefs: [7, 19] })];
  const r = S.autoFill({ nurses, assignments: [], requests: [], holidays, requirement: { day: 1, night: 1, floor: 1 }, weekStart: WEEK });
  assert.ok(r.capOverrides > 0);
  assert.ok(r.added.filter(a => a.why.overCap).length === r.capOverrides);
});

test('nobody is scheduled more than six days in a row, even when that leaves hours uncovered', () => {
  const nurses = [rn(1, { prefs: [7, 19] }), rn(2, { prefs: [7, 19] })];
  let all = [];
  for (let w = 0; w < 3; w++) {
    const weekStart = S.addDays(WEEK, w * 7);
    all = all.concat(S.autoFill({ nurses, assignments: all, requests: [], holidays, requirement: { day: 1, night: 1, floor: 1 }, weekStart, idPrefix: 'w' + w + '-' }).added);
  }
  for (const n of nurses) {
    const days = [...new Set(all.filter(a => a.nurseId === n.id).map(a => Date.parse(a.date + 'T00:00:00Z') / 86400000))].sort((x, y) => x - y);
    let run = 0, longest = 0, prev = null;
    for (const d of days) { run = prev !== null && d === prev + 1 ? run + 1 : 1; prev = d; longest = Math.max(longest, run); }
    assert.ok(longest <= 6, 'longest run was ' + longest);
  }
});

test('uncovered hours come with the rule that blocked each nurse, and the roster check does the arithmetic', () => {
  const nurses = [rn(1, { prefs: [7, 19] }), rn(2, { prefs: [7, 19], cert: false })];
  const requests = [{ nurseId: 'n1', date: '2026-12-23', type: 'PTO', status: 'approved' }];
  const input = { nurses, assignments: [], requests, holidays, requirement: { day: 1, night: 1, floor: 1 }, weekStart: WEEK };
  const r = S.autoFill(input);
  assert.ok(r.shortAfter > 0);
  assert.equal(r.uncovered.reduce((s, g) => s + g.hours, 0), r.shortAfter);
  assert.ok(r.uncovered.some(g => g.reasons['approved time off'] === 1));
  const d = S.diagnose(input);
  assert.equal(d.need, 168);
  assert.equal(d.contracted, 72);
  assert.equal(d.certified, 36);
  assert.equal(d.singleCoverageHours, 168);
});

test('call-off replacements stay within role, explain exclusions, and rank by the same objective', () => {
  const nurses = roster();
  const filled = S.autoFill({ nurses, assignments: [], requests: [], holidays, requirement, weekStart: WEEK }).added;
  const target = filled.find(a => a.date === '2026-12-23' && a.start === 19);
  const out = S.rankReplacements({ nurses, assignments: filled, requests: [], holidays, requirement, weekStart: WEEK, shiftId: target.id });
  assert.ok(out.candidates.length > 0);
  assert.ok(!out.candidates.some(c => c.nurseId === 'a1' || c.nurseId === target.nurseId));
  assert.ok(out.blocked.some(b => b.reason === 'shift-type lock'), 'day-only managers are listed as blocked for a night shift');
  for (let i = 1; i < out.candidates.length; i++) assert.ok(out.candidates[i - 1].cost <= out.candidates[i].cost);
});
