/* How close does autoFill get to the best plan a much longer search can find?
   Usage: node tools/gap.js [scenarios=30] [restarts=60]
   For week one of each scenario, run many random-order, random-pick fills (each followed by the same
   local search) and compare the lowest objective found with autoFill's single answer. */
const S = require('../scheduling.js');
const { makeScenario, START } = require('./simulate.js');
const [N = 30, R = 60] = process.argv.slice(2).map(Number);
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
let beaten = 0, gaps = [], rows = [];
for (let i = 0; i < N; i++) {
  const sc = makeScenario(5000 + i);
  const input = { nurses: sc.nurses, assignments: [], requests: sc.requests, holidays: sc.holidays, requirement: sc.requirement, weekStart: START };
  const e = S.autoFill(input);
  let best = Infinity, bestShort = Infinity;
  const rand = rng(99 + i);
  for (let k = 0; k < R; k++) {
    const r = S.randomRestart(input, rand);
    if (r.shortAfter < bestShort || (r.shortAfter === bestShort && r.objective < best)) { bestShort = r.shortAfter; best = r.objective; }
  }
  const comparable = bestShort === e.shortAfter;
  const gap = comparable ? (e.objective - best) / Math.max(1, Math.abs(best)) : null;
  if (bestShort < e.shortAfter || (comparable && gap > 0.001)) beaten++;
  if (gap !== null) gaps.push(gap);
  rows.push(`${sc.seed} size ${String(sc.size).padStart(2)} ratio ${sc.ratio.toFixed(2)}  engine ${e.objective.toFixed(1)} (short ${e.shortAfter})  best of ${R} restarts ${best.toFixed(1)} (short ${bestShort})  gap ${gap === null ? 'n/a' : (100 * gap).toFixed(1) + '%'}`);
}
if (process.argv.includes('--rows')) console.log(rows.join('\n'));
gaps.sort((a, b) => a - b);
console.log(`${N} scenarios, ${R} random restarts each`);
console.log(`restarts found a better plan in ${beaten}/${N}`);
console.log(`objective gap, engine vs best restart: median ${(100 * gaps[Math.floor(gaps.length / 2)]).toFixed(1)}%, worst ${(100 * gaps[gaps.length - 1]).toFixed(1)}%, best ${(100 * gaps[0]).toFixed(1)}% (negative means the engine's plan was better)`);
