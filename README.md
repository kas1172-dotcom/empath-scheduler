# EMPATH Unit Clinical Staffing & Operations Platform

An interactive portfolio demonstration of nurse scheduling, scheduling equity, and unit-level operational analytics. Built by Kapil Sharma from firsthand healthcare operational experience.

[Open the demonstration](https://kas1172-dotcom.github.io/empath-scheduler/)

## Data and intended use

The public demonstration uses **fictional staff labels and synthetic unit totals generated from formulas**. It contains no patient records, diagnoses, medical record numbers, clinical notes, or real staff roster. The figures are not hospital results or evidence of actual staffing outcomes.

Use synthetic inputs only. The demo runs in browser memory: edits reset when the page reloads. It does not read old browser storage, contact a shared state service, or send data to an AI provider. The employee view is a demonstration of a workflow, not an authenticated account.

## What to explore

- **Shift board:** one continuous week on a shared time axis. Each person has a lane with shifts drawn to scale, and the unit's coverage against its requirement sits directly underneath, hour for hour. Click a lane to add a shift, a shift to change it, an hour of coverage to see who is on.
- **Auto-fill:** closes coverage gaps for the week. Click any shift it placed to read why that nurse got it. The following week is left open on purpose so there is something to fill.
- **Equity and rules:** who has carried the night, weekend and holiday load, per FTE, with every weight editable.
- **Requests and call-offs:** approve time off and wanted shifts; rank replacements for a call-off with the same rules auto-fill uses.
- **Operations, census, trends and budget:** synthetic unit totals, staffing scenarios and scheduling-based labor estimates.
- **Employee view:** a staff member's calendar, requests and their own equity score beside the unit average.

Operations uses an independent 56-day illustrative aggregate dataset. Schedule edits do not change its historical totals. The dashboard explicitly labels this distinction. Both 7-day and 28-day windows compare against the preceding equal-length period.

## Scheduling rules

All of this lives in `scheduling.js`, which is pure, dependency-free and covered by tests.

**Hard rules.** A nurse is never offered a shift that breaks one: approved time off, minimum rest between shifts (10 hours), no overlapping shifts, a days-only or nights-only setting, one manager on at a time, no more than six days in a row, and a 60-hour weekly cap. The cap alone gives way when nobody else can cover, and the result reports it. Aides pick their own shifts and are never auto-assigned.

**One objective.** Among nurses who pass the hard rules, a shift goes to whoever raises this cost the least:

| Term | What it measures |
| --- | --- |
| Even hours | FTE-weighted squared share of contracted hours, nudged by the previous four weeks so the odd extra shift rotates |
| Past target, overtime | Hours over the weekly target (36 per FTE) and over the overtime threshold |
| Even burden | Variance of projected equity scores across nurses |
| Start preference | Shifts outside a stated start time |
| Fatigue | Days in a row past the limit, and day-to-night turnarounds inside 24 hours |
| Certified coverage | Hours staffed with nobody crisis-certified on |

**Search.** Approved shift requests are placed first and pinned. Holiday, weekend and night bands are filled next, while every week is still open. Several drafts are built (hardest-first, chronological, and seeded randomized restarts), the most promising are improved by a local search that moves or swaps the shifts it added, and the best plan is kept. Hand-placed shifts are never touched. The same inputs always give the same plan. This is a heuristic, not a proof of optimality.

## How it holds up in simulation

`npm run simulate` schedules 100 randomized units for six consecutive weeks each. Roster size (5 to 16 nurses), FTE mix, days-only and nights-only staff, start preferences, certification, the coverage requirement, holidays and a stream of approved and denied requests are all drawn at random. Hard rules are re-checked by audit code that shares nothing with the engine, and a deliberately simple fill (chronological, fewest hours first, same hard rules) is run beside it for comparison. `npm run gap` compares the engine with the best of 60 randomized restarts per scenario.

Results at the default weights, seed 1 (a second seed agreed):

| Measure | Engine | Simple fill |
| --- | --- | --- |
| Hard-rule violations, 600 simulated weeks | 0 | 0 |
| Units at 0.9x contracted capacity or better that were fully covered | 61 of 61 | 61 of 61 |
| Understaffed units (under 0.9x) fully covered as planned | 35 of 39 | 34 of 39 |
| Understaffed units still fully covered after call-offs | 30 of 39 | not modeled |
| Call-offs covered by the top-ranked replacement, staffed units | 293 of 293, 20 into overtime | not modeled |
| Call-offs covered, all units | 446 of 473, 140 into overtime, 10 over the weekly cap | not modeled |
| Equity spread, standard deviation, staffed units | about 1.1 | about 7.8 |
| Shifts matching a stated start preference | 84 to 89% | 69 to 73% |
| Hours with nobody certified on, per week, staffed units | about 3.6 | about 24 |
| Approved shift requests honored | 95% | not modeled |
| Slowest single fill / median | 0.5 s / 0.11 s | |

What the simulation also shows:

- Every unhonored shift request had a concrete cause: the same nurse had approved time off that day, more nurses asked for a slot than it had places, or it broke the rest rule. The app now warns when a request clashes with approved time off.
- Certified coverage is weighted to outrank fairness. Raising that weight from 5 to 30 cut uncertified hours by two thirds and widened the equity spread from about 0.6 to 1.1. It also means nurses without the certification are scheduled for a smaller share of their contract (about 0.55 against 0.71 overall). That is a training gap showing up in the schedule, and the weight is editable.
- Below roughly 0.9x capacity nothing schedules its way out: the engine covers more hours than the simple fill, but only with heavy overtime (about 45 hours a week across the unit) and by crossing the 60-hour cap, which it reports each time. The six-days-in-a-row limit is never crossed, so a few hours stay uncovered instead.
- Against 40 randomized restarts per scenario the engine's plan was within 2% of the best found in 29 of 30 scenarios, and identical in 18. The exception was a five-nurse roster at 0.44x capacity, 8% off.
- Call-offs are simulated at about one a week, each handed to the top-ranked replacement. In staffed units every one was covered and 7% of them cost overtime. In understaffed units 27 of 180 had nobody eligible and the shift went uncovered, which is why five units that were fully covered as planned did not stay that way.
- When hours stay uncovered, auto-fill now lists each gap with the rule that blocked each nurse (time off, rest, days in a row, shift lock, weekly cap), and the shift board flags a roster that cannot cover the requirement on contracted hours before anyone runs it.
- The low share of contract given to nurses without the crisis certification is structural, not a tuning problem. Where the requirement is one nurse at a time around the clock they got 0.12 of their contract (0.46 overall); with two on days it was 0.60 against 0.72; with two on both it was 0.83 against 0.84. A single-coverage hour needs a certified nurse, so the remedy is certification or double coverage, and the board says so.
- Not simulated: census-driven requirement changes, shift lengths other than 8 and 12 hours, or real preference data. The weights are defaults chosen from these runs, not validated with staff.

## Equity score

`score = burden points ÷ FTE + request points + carry-in`

- Burden is counted by the hour from the schedule itself: 1.0 point per 12 night hours, 1.5 per 12 weekend hours, 2.5 per 12 holiday hours (holiday replaces weekend). A Friday night earns weekend points only for the hours that fall on Saturday.
- Dividing by FTE makes the target "burden in proportion to contracted hours".
- Nights are not scored for a nurse who chose nights, and a shift a nurse asked for is not scored.
- Denied PTO adds 1.5, another denied request adds 1.0, an approved non-PTO request subtracts 0.5. Approved PTO is free: it is an earned benefit.
- Everything fades with a half-life of eight weeks and drops out after 26.
- Overtime is excluded (already paid at a premium). Call-offs are excluded (attendance is not something the unit did to the nurse).

Every weight is editable in the app. They are starting points to settle with staff, not validated policy.

## Metric definitions

| Metric | Calculation |
| --- | --- |
| Average length of stay | Sum of completed-stay hours / discharges |
| Occupancy | Patient-hours / (12 spaces × 24 hours × days) |
| NHPPD | Productive nursing hours / (patient-hours / 24); excludes aides |
| Revenue or cost per discharge | Illustrative unit total / discharges |
| Higher-acuity share | Illustrative higher-acuity patient-hours / total patient-hours |
| Additional staffing hours | Additional FTE × 36 productive weekly hours × days / 7 |

Ratios use summed numerators and denominators. Empty denominators display unavailable values. The higher-acuity category is an illustrative workload assumption, not a clinical instrument. The staffing bands and wage defaults are scenario assumptions, not legal standards or clinical recommendations.

## Run locally

Requires Node.js 20 or newer for the optional local server and tests.

```sh
npm ci
npm test
npm start
# Open http://localhost:8080
```

Alternatively, serve this directory with any static HTTP server. No build step is required. Keep `index.html`, `analytics.js`, `scheduling.js`, `operations.js` and the `fonts` folder together. Spreadsheet import loads its spreadsheet library on demand; everything else, including the typeface, is served from this folder.

## Architecture

- `index.html`: scheduling UI, employee workflow, and ephemeral demonstration state.
- `scheduling.js`: equity ledger, auto-fill objective and search, call-off ranking; shared with Node tests.
- `analytics.js`: dependency-free metric, scenario, and labor-cost calculations; shared with Node tests.
- `operations.js`: aggregate dashboard, period selection, scenario controls, and synthetic CSV export.
- `server.js`: optional Express host. Only public application assets are served.
- `tools/simulate.js`, `tools/gap.js`: the randomized stress test and the optimality-gap check described above.
- `tests/scheduling.test.js`: burden arithmetic, FTE normalization, decay, hard rules, determinism, request handling, cap fallback, replacement ranking.
- `tests/analytics.test.js`: weighted metrics, empty denominators, deterministic data, workweek boundaries, partial reports, overnight shifts, and staffing scenarios.

Labor estimates split shifts at calendar boundaries and reset overtime on Mondays. They count preceding hours in the same week for partial reporting ranges and use a separate aide wage. These calculations are planning estimates; payroll agreements, regular-rate rules, benefits, and local requirements need independent implementation and review.

## Private backend status

Legacy shared-state and AI routes remain in the server for further private development, but **are disabled by default**. They require both `ENABLE_PRIVATE_API=true` and an `APP_ACCESS_TOKEN`, and requests must supply that token as a bearer credential. The public UI never uses those routes. Do not embed a token in static source.

This gate is not a complete hospital deployment: user accounts, role-based access, audit logging, transactional storage, backup/recovery, and an approved data-governance process are not implemented. Do not use this public demonstration as a clinical system. No paid service or AI key is needed for the demo.

## Deployment

The GitHub Pages workflow publishes only the application assets (the page, three scripts and one self-hosted font) after the tests pass. It does not publish backend source, configuration, or stored state. The repository slug is retained for stable links; the application name above matches the resume.
