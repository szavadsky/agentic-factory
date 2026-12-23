# Route-table task PoC

Task reducer as a plain TypeScript route-table fold over the flow model in
`samples/flow-config/process.yaml`. `recordToEvent` from the sibling
`task-statechart` PoC classifies each `StepRecord`; `adapter.ts` converts the
event to `{ step, outcome }` plus the fields the rules read; the fold looks up
`<step>.<outcome>` then `*.<outcome>` and applies one transition.

## Files

- `engine.ts`: types, `fold`/`apply`, route lookup and bounded routes, the one
  rewind function `rework`, target transitions (`next`, `resume`, `decide`,
  `park`, `done`, `finish`, `none`, flow targets), post-record budget and decide
  bound checks.
- `rules.ts`: named rule functions for outcomes whose transition is not a
  plain target; listed below with the reducer functions they replace.
- `tables.ts`: `defaultRoutes(flow)` for the package flows and `makeFlow`. It
  adds per-step keys for each `qa: true` / `review: true` step (for example
  `browser.accept`, `browser.changes` in `computer-use`).
- `adapter.ts`: sibling `TaskEvent` -> route `Outcome`.
- `fold.ts`: `createFoldSession`, `foldTask`, `summaryOf`; applies the kernel
  revision-start window.
- `model.ts`, `simulator.ts`, `differential.test.ts`: copied from
  `../task-statechart/`; `simulator.ts` and `model.ts` are byte-identical, and
  the simulator's existing `./fold.js` import resolves to this folder's
  `fold.ts`. `differential.test.ts` changes the describe title and asserts
  `mismatchCount === 0`.
- `engine.test.ts`, `loc.test.ts`, `perf.test.ts`, `override.test.ts`.

## State

`TaskState` has 28 top-level fields instead of the reducer's 46 fields in
`ReduceState` (`derive-types.ts`):

- position/counters: `at`, `round`, `used`, `calls`, `crqs`, `grants`,
  `decideCalls`.
- pending/terminal: `signal`, `resume`, `saved`, `pending`, `park`, `verdict`,
  `terminal`.
- rule facts: `gateFix`, `gateFixCount`, `gatesFailures`, `gate`, `mergeFix`,
  `changes`, `clean`, `resolveRan`, `emptyFix`, `lastChecksTree`,
  `countedTree`, `carry`, `seenTurn`, `crash`.

Every return to the flow's first/fix step goes through `rework` in `engine.ts`
with one mode: `changes`, `gate`, `clean`, `mergeGate`, `sync`, `reminder`,
`decideGate`, `plain`.

## Rules and replaced reducer code

Rule parameters: a rule-owned key keeps its rule. Config may add only `to` (rework target, default `fixTarget`), and for bounded rules `max` and `spent`. `makeFlow` rejects a plain string target, a different rule, or an unsupported parameter. `to` is read by `productiveDone`, `checksRed`, `checksCleanliness`, `qaChanges`, `reviewChanges`, `reviewReject`, `mergeRed`, `mergeConflict`, `syncConflict`, `decideChanges`, and `decideSpent`. Bounded rules read `max`/`spent`: `checksRed` and `checksCleanliness` (gate-fix limit, default `checksFixLimit`), `qaChanges`, `reviewChanges`, `reviewReject` (default step `changeRequests`), `mergeRed` (default `checksFixLimit`), `mergeConflict` (`max: 0` disables the resolve turn), `decideChanges` (default `decideBound`), and `decideSpent` (default `decideLimit`; `spent` or `to` overrides park). Natural signal/park kinds are kept when `spent` selects `decide` or `park`. `override.test.ts` covers the UI flow `research -> implement -> style -> browser(qa, changeRequests 1) -> qa -> review` with `fixTarget: implement` and `browser.changes: { to: "style" }`: bookkeeping matches the default route except position, the second `browser.changes` raises `invalid-outcome`, and `makeFlow` rejects `{ "qa.changes": "style" }`.

| rule | outcome / target | reducer lines replaced |
| --- | --- | --- |
| `productiveDone` | `*.done` | `derive-task-empty-diff.ts:28-131` (`settleEmptyDiff`, `sameEmptyFix`, `classifyEmptyDiff`), `derive-task-verdict.ts:36-59` (`applyAnswer`), `derive-task-turn.ts:282-304` (cleanliness justification), `derive-task-facts.ts:153-173` (`committedNothing`) |
| `checksRed` | `checks.red` | `derive-task-gates.ts:109-278` (`applyChecks`, `raiseRedChecksSignal`, `settleDeferredEmptyFix`, `settleUncoveredRedChecks`, `settleRedChecks`), `derive-task-gates.ts:44-57` (`advancePendingChecks`) |
| `checksCleanliness` | `checks.cleanliness` | `derive-task-gates.ts:59-107` (`handleCleanlinessRevision`, cleanliness branches of `settleChecksVerdict`), `derive-task-facts.ts:239-258` |
| `checksCrash` | `checks.crash` | `derive-task-gates.ts:119-129`, `derive-task-gates.ts:449-480` (`recordStepCrashRepeat`) |
| `qaChanges` | `qa.changes` | `derive-task-verdict.ts:385-441` (`applyQa`, `applyQaChanges`), `derive-task-reject.ts:11-38` (`startFixRound`) |
| `reviewChanges` | `review.changes` | `derive-task-verdict.ts:257-343` (`applyVerdict`, `applyChanges`) |
| `reviewReject` | `review.reject` | `derive-task-reject.ts:40-57` (`applyReject`), `derive-task-verdict.ts:257-307` |
| `reviewMissing` | `review.missingVerdict`, `review.invalidOutput` | `derive-task-verdict.ts:195-220`, `derive-task-verdict.ts:257-307` (no branch for a missing review verdict) |
| `mergeRed` | `merge.red` | `derive-task-gates.ts:315-380` (`applyMergeGates`) |
| `mergeConflict` | `merge.conflict` | `derive-task-gates.ts:382-421` (`applyMergeConflict`) |
| `resolveDone` | `resolve.done` | `derive-task-state.ts:99-138` (`routeResolve`) |
| `crash` | `*.crash`, `*.scriptCrash` | `derive-task-turn.ts:56-115`, `derive-task-gates.ts:423-480` (`applyScriptFailure`, `recordStepCrashRepeat`) |
| `overflow` | `*.overflow` | `derive-task-turn.ts:117-145` (`raiseOverflowSignal`) |
| `containment` | `*.breach` | `derive-task-state.ts:151-168`, `derive-task-turn.ts:321-372` |
| `syncConflict` | `*.syncConflict` | `derive-task-gates.ts:494-522` (`applySyncConflict`), `derive-task-turn.ts:306-319` (restore in engine prelude) |
| `baseAdvance` | `base-advance.advance` | `derive-task-reduce.ts:52-75` (`applyRecord` base-advance) |
| `decideApprove` | `decide.approve` | `derive-task-decide.ts:110-148` (`approveSignal`), `derive-task-verdict.ts:36-59` |
| `decideChanges` | `decide.changes` | `derive-task-decide.ts:150-186` (`grantGateFix`, `grantFixRound`), `derive-task-reject.ts:11-38` |
| `decideReject` | `decide.reject` | `derive-task-decide.ts:47-108` (`applyDecideTurn`) |
| `decideNoOutput` | `decide.noOutput` | `derive-task-decide.ts:47-108` |
| `decideInvalid` | `decide.invalidOutput` | `derive-task-decide.ts:47-108` |
| `decideSpent` | `decide.spent` (post-record) | `derive-task-state.ts:170-185` (`settleDecideBound`) |
| `terminal` | `finish.ok`, `park.terminal`, `cancel.terminal` | `derive-task-facts.ts:104-135` (`terminalOf`), `derive-task-reduce.ts:114-150` (`finishReduction`) |
| `noop` | `*.truncated`, `*.cancelled`, `*.infra`, `*.recoverySealed`, `*.launchOnly`, `checks.infra`, `merge.infra` | `derive-task-turn.ts:56-115` early returns, `derive-task-gates.ts:109-144` all-infra return |

Plain route targets in `tables.ts`: `*.blocked`, `*.failed`, `*.refused`,
`qa.invalidOutput`, `merge.failed` -> `park`; `merge.ok` -> `done`;
`checks.green`, `qa.accept`, `review.approve` -> `next`.
`raiseBudgetSignal` (`derive-task-verdict.ts:358-383`) is implemented in
`engine.ts` `afterRecord`; `settlePhase` / `finishReduction`
(`derive-task-reduce.ts:106-150`) are in `summaryOf` in
`fold.ts`.

## Differential

Same simulator as `../task-statechart/`: seed `20261218`, 2000 runs each for
`implement-review`, `just-implement`, `spike`, 200 runs each for `fact-find`,
`analysis`, `poc`, `computer-use`, `noqa`, max 40 records per run, compared
after every record on `phase`, `round`, `parkKind`, `pendingSignalKind`,
`verdict`, `decideCalls`.

Result from one `bun test` run:

- Runs: 7000
- Records compared: 75,148
- Mismatches: 0
- Differential elapsed: 3,455 ms
- Sibling result in `../task-statechart/README.md`: 75,148 records, 30
  mismatches, 16,717 ms.

By flow:

| flow | runs | records compared | mismatches |
| --- | ---: | ---: | ---: |
| implement-review | 2000 | 29646 | 0 |
| just-implement | 2000 | 16885 | 0 |
| spike | 2000 | 16254 | 0 |
| fact-find | 200 | 1041 | 0 |
| analysis | 200 | 2849 | 0 |
| poc | 200 | 2275 | 0 |
| computer-use | 200 | 3240 | 0 |
| noqa | 200 | 2958 | 0 |

Mismatches to report verbatim: none (0).

All 76 simulator feature counters are exercised; the run prints them. Features
covered by this fold:

- QA/review verdicts including missing verdict and invalid QA verdict, QA
  changes without findings, and changes on the last acceptance call.
- Checks green, red, all-infra red, cleanliness red with accepted-line drain,
  crash and recovery-sealed crash; first-red signal and gate-fix bound; merge
  gates, merge reds, conflicts, resolve with and without outside files, and
  merge park kinds.
- Decide approve/changes/reject/no-outcome/invalid-verdict, decide
  blocked/failed/refused/truncated/cancelled/infra/crash/recovery-sealed/
  overflow, decide call bound, crash-second and infra-second signals.
- Sync conflict, containment, overflow, productive upscope/no-outcome, base
  advance, creation advance, commit records, finish record.

Implemented but not exercised by the shared simulator (same generator as the
sibling):

- Empty-diff: `productiveDone` implements the first zero-edit gate-fix
  reminder, second identical zero-edit `empty-diff` signal, and cleanliness
  deferred empty fix; the simulator emits distinct productive trees, so
  recurring-tree records are not generated.
- QA judged-tree fast path (`tree === lastChecksTree`) is implemented in
  `nextTarget`; the simulator emits a new QA tree each turn.
- Script-crash mirror on a flow step is implemented in `crash`; the simulator
  emits crashes as agent records.
- Sync signal save/restore across a clean first-step turn is implemented in
  the engine prelude; the simulator generates sync conflicts on non-decide
  phases.
- Revision-start window is in `foldTask`; differential runs at revision 0.
- Terminal `park`/`cancel` records map to `terminal`; the simulator stops at
  phase `parked`/`done` before appending them (`finish.ok` and `merge.ok` are
  exercised).

Not modeled (same as sibling): adjudication modes (`adjudicate`,
validate-review/`iterateAuthor`), DAG `after` flows, no-progress fingerprints,
gate adjudications, multi-line cleanliness findings.

## Perf

Same 5,000-record measurement as `../task-statechart/perf.test.ts` (records:
base-advance, commit, setup, truncated implement, sync; 5 trials, median;
`DEFAULT_FLOWS["implement-review"]`):

```
[perf] records=5000 trials=5 foldTaskMedianMs=5.82 reduceTaskMedianMs=1.42 ratio=4.1x phase=implement
```

Sibling README reports its XState fold as 26x slower than `reduceTask`.

## LOC

From `loc.test.ts` (line counts include comments and blank lines):

```
[loc] engine=623 rules=611 tables=151 adapter=280 total=1665 reducer=2845 sibling=3254 (foldSession=103 reusedSiblingClassifier=526 totalWithReusedClassifier=2191)
```

- `engine.ts + rules.ts + tables.ts + adapter.ts`: 1,665 lines
- reducer replaced: 2,845 lines
- sibling (`compile.ts + fold.ts + model.ts + classify.ts`): 3,254 lines
- with the reused sibling `classify.ts` (526 lines) added to this PoC's four
  files: 2,191 lines; `fold.ts` session adds 103 lines.

## How to run

From this folder (then-pinned Bun, yaml 2.9.1):

```
bun install
bun test
```

`bun test` prints differential counts and features, LOC counts, and perf ms
(14 tests across 5 files, 4.28 s, exit 0).
