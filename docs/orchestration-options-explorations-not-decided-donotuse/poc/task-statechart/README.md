# Task statechart PoC

XState v5 re-expression of the task reducer: StepRecords are classified into
typed events, the compiled machine folds them as a pure `assign`-only reducer,
and the fold summary is compared with the real `reduceTask` after every record.

## What it shows

- `classify.ts`: `recordToEvent(rec, flow)` turns a StepRecord into one typed
  event (turns, failure stops, verdicts, checks, merge, resolve, decide,
  commit, base-advance, sync conflict, terminal records). Outcome
  interpretation lives here.
- `compile.ts`: `compileTaskFlow(flow)` builds the machine from ONE shared
  `setup({ types, guards, actions })` vocabulary. States: one compound state
  per configured agent step (`sync -> turn -> validate -> commit`), `checks`,
  `merge`, `resolve`, `finish`, `decide` (signal), and final `parked` / `done`.
  Counters (`calls`, `changeRequests`, `grants`, `gateFixCount`, `decideCalls`,
  `round`) live in context; bounds are guards; signals raise an internal
  `SIGNAL_PENDING` interrupt handled on the `active` parent with the resume
  point recorded in context.
- Optional flow routes: `fixTarget` and `<step|kernel>.<outcome>` keys
  (`<step>.changes`, `<step>.reject`, `<step>.noOutcome`, `checks.red`,
  `checks.cleanliness`, `merge.gates`, `merge.conflict`, `sync.conflict`).
  Absent keys keep today's targets.
- `fold.ts`: `foldTask(task, records, flow)`, `createFoldSession` and
  `foldDetailed`. The summary matches `phase`, `round`, `parkKind`,
  `pendingSignalKind`, `verdict`, `decideCalls`.
- `simulator.ts` + `differential.test.ts`: loads package `config/process.yaml`
  flows, drives the real `reduceTask` phase by phase, appends records built
  with the kernel test helpers, and compares the fold after every record.
- `extension.test.ts`: `research -> implement -> style -> browser(qa,
  changeRequests 1) -> review(2)` with `routes: { fixTarget: "implement",
  "browser.changes": "style" }`: review changes return to `implement`
  (research not replayed), browser changes return to `style`; a second test
  shows `checks.red` and `implement.noOutcome` routes.

## How to run

From this folder (then-pinned Bun, xstate 5.33.5, @xstate/graph 3.0.4):

```
bun install
bun test
```

## Measured results

Recorded from one `bun test` run (total 5 tests across 4 files, 19.03 s,
test exit 0):

### Differential (`differential.test.ts`)

- Runs: 7000
  - 2000 runs each for `implement-review`, `just-implement`, `spike`
  - 200 runs each for `fact-find`, `analysis`, `poc`, `computer-use`, `noqa`
- Max records per run: 40
- Records compared: 75,148
- Mismatches: 30
- Differential test elapsed: 16,717 ms

By flow:

| flow | runs | records compared | mismatches |
| --- | ---: | ---: | ---: |
| implement-review | 2000 | 29646 | 12 |
| just-implement | 2000 | 16885 | 1 |
| spike | 2000 | 16254 | 2 |
| fact-find | 200 | 1041 | 0 |
| analysis | 200 | 2849 | 1 |
| poc | 200 | 2275 | 0 |
| computer-use | 200 | 3240 | 0 |
| noqa | 200 | 2958 | 14 |

First stored mismatch, verbatim:

```
[differential] MISMATCH flow=implement-review run=1916 recordIndex=20 real={"phase":"implement","round":3,"decideCalls":1,"verdict":"changes"} fold={"phase":"checks","round":3,"decideCalls":1,"verdict":"changes"} state={"active":"checks"}
  records: 1:implement:agent:upscope | 2:commit:script:true | 3:checks:script:infra | 4:checks:script:true | 5:qa:agent:infra | 6:commit:script:true | 7:qa:agent:cancelled | 8:commit:script:true | 9:qa:agent:done | 10:commit:script:true | 11:implement:agent:done | 12:commit:script:true | 13:checks:script:false | 14:implement:agent:infra | 15:commit:script:true | 16:decide:agent:done | 17:commit:script:true | 18:implement:agent:done | 19:commit:script:true | 20:checks:script:false
```

Second stored mismatch, verbatim (same run/records plus records 21-23):

```
[differential] MISMATCH flow=implement-review run=1916 recordIndex=23 real={"phase":"implement","round":3,"decideCalls":1,"verdict":"changes"} fold={"phase":"decide","round":3,"decideCalls":1,"pendingSignalKind":"gates","verdict":"changes"} state={"active":"decide"}
  records: 1:implement:agent:upscope | 2:commit:script:true | 3:checks:script:infra | 4:checks:script:true | 5:qa:agent:infra | 6:commit:script:true | 7:qa:agent:cancelled | 8:commit:script:true | 9:qa:agent:done | 10:commit:script:true | 11:implement:agent:done | 12:commit:script:true | 13:checks:script:false | 14:implement:agent:infra | 15:commit:script:true | 16:decide:agent:done | 17:commit:script:true | 18:implement:agent:done | 19:commit:script:true | 20:checks:script:false | 21:implement:agent:upscope | 22:commit:script:true | 23:checks:script:false
```

The other three stored mismatches are records 24-26 of the same run: real
phases `checks`, `checks`, `qa` against fold `decide` with
`pendingSignalKind: "gates"`. Remaining mismatches were counted by flow but not all printed (the test prints the first 5 entries; 12/1/2/1/14 by flow).
Not isolated due to the time box. The route-table PoC (`../route-table/`)
folds the same seeded records incrementally, without any forward scan, and
reports 0 mismatches, so these 30 are defects of this XState port, not a limit
of incremental folding.

Features exercised (counts are from the 76 feature counters in that run; full
list printed by the test): `turn.productive.done=11019`, `turn.qa.accept=1906`,
`turn.qa.changes=676`, `turn.qa.changes-no-findings=115`,
`turn.qa.invalid-verdict=108`, `turn.review.approve=1200`,
`turn.review.changes=1290`, `turn.review.reject=679`,
`turn.review.missing-verdict=160`, `checks.green=8662`, `checks.red=4387`,
`checks.cleanliness-red=973`, `checks.infra-red=781`, `checks.crash=727`,
`checks.crash-second=362`, `checks.recovery-sealed=240`, `commit=24251`,
`base-advance=1044`, `sync.conflict=720`, `merge.ok=1067`, `merge.gates=891`,
`merge.conflict=887`, `merge.infra=117`, `merge.merge-failed=121`,
`merge.no-progress=118`, `merge.other-failure=85`, `resolve.empty=534`,
`resolve.outside=236`, `finish.ok=898`, `decide.approve=1478`,
`decide.changes=1343`, `decide.reject=862`, `decide.blocked=227`,
`decide.failed=154`, `decide.refused=301`, `decide.invalid-verdict=292`,
`decide.no-outcome=320`, `decide.truncated=185`, `decide.cancelled=98`,
`decide.infra-free=123`, `decide.crash=216`, `decide.crash-second=122`,
`decide.recovery-sealed=127`, `decide.overflow=138`, and per-step
blocked/failed/refused/truncated/cancelled/infra-free/crash/recovery-sealed/
overflow/containment/upscope/no-outcome counters for productive, QA and review
turns (e.g. `turn.productive.containment=165`, `turn.qa.containment=38`,
`turn.review.containment=41`).

Features skipped or partial:

- Adjudication modes: legacy single-review `adjudicate` is compiled but not
  run in the differential; validate-review flows (`iterateAuthor`) are not
  modeled (`compileTaskFlow` throws an error).
- DAG `after` flows are not modeled (`compileTaskFlow` throws an error).
- No-progress fingerprint signals are not modeled; the simulator uses unique
  trees and unique summaries so `raiseRepeatSignal` is not exercised.
- Empty-diff signals (reminder/deferred/signal) are not modeled; the simulator
  never commits a recurring tree.
- QA judged-tree fast path: the machine implements the `tree ===
  lastChecksTree` check, but the simulator emits a fresh QA tree each turn and
  does not exercise the skipped-checks path.
- Cleanliness: first revision and accepted-line drain are modeled and
  exercised (`checks.cleanliness-red=973` with one fixed finding line); the
  unaccepted line after a revision and multi-line findings are not modeled.
- Gate-adjudication coverage, merge gate adjudications, and the
  recovery-sealed script-crash mirror record are not exercised.
- `syncSignal` pause/restore across a clean turn is present in context/actions
  but not exercised; sync conflicts are generated only when no signal is
  pending.
- Revision bumps: `foldTask` applies the revision start window, but the
  differential runs at revision 0.
- Terminal `park`/`cancel` script records are handled by the machine but the
  simulator stops at phase `parked` and never appends them.

### Kernel actions represented and parity

- Per agent step compound state: `sync -> turn -> validate -> commit`.
  Pre-turn sync conflict (`sync` record with `base-conflict`) is handled on the
  `active` parent and routes to the configured fix target; a clean pre-turn
  sync **leaves no record today** (only `base-advance` when the head moved), so
  the fold cannot observe it; `SYNC_OK` is a synthetic event used only by the
  statechart/path alphabet, and a turn record implicitly advances `sync`/`turn`
  into `validate`.
- `validate` holds output presence/schema-validity branches: refusal,
  blocked/failed, missing/invalid outcome, containment, truncation,
  cancellation, crash/timeout, recovery-sealed crash, free infra, overflow.
  Outcome repair asks **leave no separate record today**: repair asks and
  findings live on the agent record (`attempts`, `repairFindings`, final
  `outcome.status: "failed"`), so the fold sees only the final record, not the
  individual repair asks.
- `commit`: the kernel's mechanical `commit` script record is a real state
  (`COMMIT_RECORD`, 24,251 generated). For a record list that omits commit
  records, the commit state completes on the next record and replays that
  record in the due state (guarded wildcard), keeping the summary equal to the
  reducer's phase view.
- `checks`: green, red (first-run signal, within-bound fix turn, bound
  exhaustion signal), all-infra red skip, cleanliness red, checks crash repeat
  and recovery-sealed crash. The real first-red decision also checks
  `legacyGateFixFollows` by looking at later records; the machine sees only
  appended records (the route-table PoC matches without that lookahead).
- `merge`: terminal ok, merged-result gates red (first fix turn, later gates
  signal), conflict (resolve turn, second conflict signal), infra stop,
  no-progress/merge-failed/other failure parks. Merge sync-with-head leaves
  only its conflict/gates outcome record; coverage adjudications are skipped.
- `resolve` (script clean resolve and agent resolve turn with empty/outside
  paths, including the no-acceptance stuck park) and `finish` (spike terminal)
  are explicit states.
- `decide`: all signal kinds share the parent interrupt and a recorded resume
  (`past-step`, `retry-step`, `checks`, `merge`), with `decideCalls` guards and
  the spent-budget park; approve/changes/reject/blocked/failed/refused/
  invalid/no-outcome and decide-step infra reactions are exercised.

### Path check (`path.test.ts`)

- Default machine options with full snapshot serialization and 15-event
  alphabet at `limit: 120`: `getShortestPaths` threw
  `"Traversal limit exceeded"` (reported verbatim).
- With a coarsened serializer (control state + relevant/capped context fields)
  and `toState = done or pendingSignal != null`: 171 shortest paths, max path
  length 25 events, all paths ended at a final or waiting state
  (`final:"done"=104`, `waiting:gates=39`, `waiting:conflict=13`,
  `waiting:invalid-outcome=10`, `final:"parked"=5`), 109 ms in the recorded
  run. The bounded check restricts to a finite representative alphabet; a
  repeated external sync-conflict loop is not bounded and makes the
  full-context traversal exceed the limit.
- The @xstate/graph default wrapper injects a bare event for every owned event
  descriptor missing from the supplied event list and always serializes full
  context by default; that is why the context-counter traversal fails at the
  default limit.

### Perf (`perf.test.ts`)

- 5,000 records, 5 trials (median):
  - `foldTask`: 62.36 ms
  - `reduceTask`: 2.39 ms
  - ratio: 26.1x

### LOC

Classifier + compiler + fold: 526 + 2452 + 140 = 3118 lines
(`model.ts` shared helpers: 136 lines; `simulator.ts`: 961;
tests: differential 49, path 118, perf 83, extension 185).

Real reducer files replaced / mirrored (`wc -l`):

| file | lines |
| --- | ---: |
| `src/kernel/derive-task-reduce.ts` | 192 |
| `src/kernel/derive-task-verdict.ts` | 449 |
| `src/kernel/derive-task-reject.ts` | 57 |
| `src/kernel/derive-task-decide.ts` | 187 |
| `src/kernel/derive-task-gates.ts` | 525 |
| `src/kernel/derive-task-turn.ts` | 372 |
| `src/kernel/derive-task-state.ts` | 185 |
| `src/kernel/derive-task-facts.ts` | 268 |
| `src/kernel/derive-task-empty-diff.ts` | 147 |
| `src/kernel/derive-task-dag.ts` | 200 |
| `src/kernel/review.ts` | 210 |
| `src/kernel/pending-signal.ts` | 53 |
| total | 2845 |

The PoC's classifier+compiler+fold (3118 lines, 3254 with `model.ts`) is
larger than the 2845 lines of real reducer files listed; the machine also
carries explicit kernel sub-states and route tables that the real files keep
implicit.

## Files

- `.gitignore`, `package.json`, `bun.lock`
- `model.ts`, `classify.ts`, `compile.ts`, `fold.ts`, `simulator.ts`
- `differential.test.ts`, `extension.test.ts`, `path.test.ts`, `perf.test.ts`
- `README.md`
