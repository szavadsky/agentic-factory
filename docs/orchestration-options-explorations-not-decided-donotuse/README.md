# Orchestration flows: options for a configurable, compact kernel

Exploration, not a decision; nothing here is wired into the factory. Code
references are to `plugins/software-factory/src/kernel/` at `cedd3d34d`.
Numbers are measured unless marked *estimate*; commands and file lists are in
[Evidence](#evidence).

## Summary

- **Today.** 18,746 lines of orchestration in 80 files. Where an outcome goes,
  and how the kernel reacts to its own steps (sync, output check, commit,
  gates, merge), is code. Bugs cluster where one decision is computed in
  several places: relaunch, checker referral, concern funnel.
- **What was measured.** Four PoCs on the real code, two of them against the
  real task reducer with the same differential simulator (7,000 runs, all
  eight package flows, compared after every record):
  - Task flow as a **plain route table over records**: 0 mismatches on
    75,148 records, on 6 of the reducer's 16 output fields. With config
    parameters on every rule-owned outcome it is 2,430 lines, more than the
    at most 2,114 reducer lines it would delete on the same scope.
  - The same task flow as an **XState machine**: 30 mismatches, 3,254 lines,
    23–26x slower than today. The checker window in XState: 0 mismatches at
    4.4x the lines of the functions it replaces.
  - **LangGraph**: 22 packages, 1.13 MB bundled, its own checkpoints.
    **Durable workflow code**: an edited flow breaks every in-flight task.
- **Recommendation: one flow model in config, reached by refactoring the
  existing code; no new library, no rewrite.** Task flows and core flows
  (launch, wave end, boundary, checker, plan review, PM ladder) use one
  config shape: steps, `<step>.<outcome>` routes, budgets, kernel-owned rules
  that take parameters. The task reducer's `apply*` functions become those
  rules in place; the route-table PoC is the reference that every refactor
  step is compared against. Core sequencing becomes tables run by one small
  driver. Decision tables on an event-sourced fold are the established
  concept; the library options cost more code here than they remove.
- **What it buys:** every outcome routable in config, kernel steps included;
  core and task flows written alike; one decision path per protocol; one STOP
  check instead of 61. **What it does not buy:** fewer rules. No option
  measured here makes the task rules smaller; a rewrite makes them larger.

## 1. Today

### Size

| Area | Lines | Files |
|---|---:|---:|
| Task reducer | 2,845 | 12 |
| Task live settlement | 1,308 | 3 |
| PM ladder and routes | 3,051 | 14 |
| Checker, boundary, consult | 2,683 | 10 |
| Wave and dispatch | 4,137 | 16 |
| Launch, resume, recovery | 2,537 | 15 |
| Concern dispositions and holds | 2,185 | 10 |
| **Total** | **18,746** | **80** |

### Causes

1. **Task state is 46 loose fields.** `ReduceState`
   ([derive-types.ts:77](../../plugins/software-factory/src/kernel/derive-types.ts#L77))
   holds `phase`, `stepIndex` and flags such as `gateFix`, `gateLastCall`,
   `mergeFix`, `changesPending`, `cleanlinessRevision`, `pendingChecks`,
   `emptyFixStreak`. Eight rework sites in five files each reset their own
   subset and set `stepIndex = 0; phase = context.firstStep`.
2. **One decision is computed in several places.** "Did the checker refer to
   the architect?" is answered live
   ([boundary-checker.ts:80](../../plugins/software-factory/src/kernel/boundary-checker.ts#L80)),
   from records ([:120](../../plugins/software-factory/src/kernel/boundary-checker.ts#L120)),
   on resume ([resume.ts:34](../../plugins/software-factory/src/kernel/resume.ts#L34))
   and in the wave-end epic pass
   ([dispatch-epic-check.ts:86](../../plugins/software-factory/src/kernel/dispatch-epic-check.ts#L86)).
   The live and record answers differ in code (exhaustion, `seq` order,
   follow-up matching). A deleted custom flow derives as `implement-review`
   ([derive/state.ts:90](../../plugins/software-factory/src/kernel/derive/state.ts#L90))
   but cannot dispatch
   ([flow-context-step.ts:37](../../plugins/software-factory/src/kernel/flow-context-step.ts#L37)).
3. **Control flow is copied.** The PM retry loop exists four times
   ([ladder.ts:198](../../plugins/software-factory/src/kernel/pm/ladder.ts#L198),
   [steer.ts:109](../../plugins/software-factory/src/kernel/pm/routes/steer.ts#L109),
   [stall.ts:153](../../plugins/software-factory/src/kernel/pm/routes/stall.ts#L153),
   [plan-check.ts:312](../../plugins/software-factory/src/kernel/pm/routes/plan-check.ts#L312)).
   STOP is checked at 61 call sites, five in the 70-line `boundary.ts`.
4. **Routing constants live in code.** Rework restarts at the first step in
   linear flows and at the requester's upstream cone in DAG flows
   ([derive-task-dag.ts:54](../../plugins/software-factory/src/kernel/derive-task-dag.ts#L54)).
   The PM gets exactly two attempts per alias
   ([ladder.ts:82](../../plugins/software-factory/src/kernel/pm/ladder.ts#L82));
   a plan gets at most one owner return
   ([boundary-tail.ts:314](../../plugins/software-factory/src/kernel/boundary-tail.ts#L314)).
   Wave-end order, the ten consult triggers and the checks placement rule are
   code; one flake rerun, one overflow retry, crash threshold 2 and concern
   batch 25 are constants.

### Gaps against intent

| Intent | Code | Where |
|---|---|---|
| [ConfigurableFlowsAndOptions](../../intent/configuration.md): "the flow maps each outcome to its next step" | Only step order, bounds and flags are config | rework sites above |
| [AgenticParkAndKeptBranches](../../intent/task-flow.md): park is never a kernel counter | Decider calls spent → park | [derive-task-state.ts:170](../../plugins/software-factory/src/kernel/derive-task-state.ts#L170) |
| Same: a failed turn is a signal, not a park | Output still invalid after repair asks → synthetic `failed` → park | [agent/price.ts:149](../../plugins/software-factory/src/kernel/agent/price.ts#L149), [flow-result.ts:157](../../plugins/software-factory/src/kernel/flow-result.ts#L157) |
| Same | Merge no-progress, merge failed, integration moved → park | [derive-task-gates.ts:303](../../plugins/software-factory/src/kernel/derive-task-gates.ts#L303) |
| Same | Decide turn crashing twice or overflowing → park | [derive-task-gates.ts:461](../../plugins/software-factory/src/kernel/derive-task-gates.ts#L461), [derive-task-turn.ts:123](../../plugins/software-factory/src/kernel/derive-task-turn.ts#L123) |
| [AdvisoryPlanReview](../../intent/actors.md): "more than one architect turn when concerns are raised" | One owner return per plan | [boundary-tail.ts:314](../../plugins/software-factory/src/kernel/boundary-tail.ts#L314) |

### Change history behind the causes

| Area | Commits | Cause |
|---|---|---|
| Task flow edge cases | `86010ae72` reject strikes, `075463055` zero-edit gate fix, `c231bdef1` disputed concerns | 1 |
| Relaunch and checker window | `5d0d30a22` consult gate and sticky referral, `2c696b58c` recovery-sealed records counted, `354a858e2` crash relaunch session, `0044cc636` resume detour | 2 |
| Escalation and funnel | `e960bb358` CI incident consult, `7b6306855` unjudged concern in the architect pack, `f72769c9b`/`a775f1cee` referral chains and root holds, `e21d2423a` gate concern closed by the architect's view, `b829ae23c` repeated pack entries, `ca5cdc690` separate holds | 2 |

## 2. The flow model every option must express

Kernel actions are steps of the flow, with outcomes and routes, like agent
turns. Today they exist and write records; their reactions are code.

| Kernel step | Record | Outcomes | Reaction today |
|---|---|---|---|
| Pre-turn branch sync | `base-advance` when the head moved, `sync` on conflict; nothing when clean | clean, conflict | conflict → one extra dev turn outside bounds |
| Agent turn | agent record (`stop`, `outcome`, `attempts`) | done, blocked, refused, failed, crash, overflow, infra | blocked, refused, failed → park; second crash → decider; overflow → one de-novo retry, then decider; infra → re-queue, `run.onInfra` decides wait or stop |
| Output check | on the agent record (`repairFindings`, `asks`) | valid, missing, invalid | in-session repair asks (`process.reminders`, default 1), then `failed` |
| Commit | `commit` | ok, failed | failed → park |
| Containment | cause on the agent record | ok, breach | breach → decider |
| Task checks | `checks`, `gate-flake` | green, infra, red, cleanliness red | first charged red → decider; then gate fixes up to the checks bound; then decider |
| Merge | `merge`, `merge-checks` | ok, red, conflict, no-progress, failed, moved | red → fix turn on the gate-fix budget, then decider; conflict → one `resolve` turn, then decider; no-progress, failed, moved → park |
| Decide (synthetic, reviewer alias) | agent record | approve, changes, reject, none, crash, overflow | approve → resume point; changes → fix grant; reject, spent, second crash, overflow → park |
| Finish (spike, nogit) | `finish` | ok | done |

Today's `implement-review`, as one diagram:

```mermaid
stateDiagram-v2
  [*] --> implement
  state implement {
    [*] --> sync
    sync --> turn
    sync --> syncFix: conflict
    syncFix --> turn
    turn --> commit: output valid, after repair asks
    commit --> [*]
  }
  implement --> checks
  checks --> qa: green
  checks --> decide: first charged red or bound spent
  checks --> implement: red within the gate-fix budget
  qa --> checks2: accept
  qa --> implement: changes within bound
  qa --> decide: bound spent or changes on the last call
  checks2 --> review: green
  review --> merge: approve
  review --> implement: changes or reject within bound
  review --> decide: bound spent or changes on the last call
  review --> parked: reject on the last call
  merge --> done: green
  merge --> implement: merged gates red
  merge --> resolve: conflict
  resolve --> merge
  merge --> decide: red or conflict again
  merge --> parked: no-progress, failed, moved
  decide --> implement: changes
  decide --> resumePoint: approve
  decide --> parked: reject, spent, crash twice, overflow
  implement --> parked: refused, blocked, failed
  implement --> decide: crash twice, overflow, breach, no progress, empty diff
```

**Vocabulary.**

- A *step* is an agent turn or a kernel step. Sync, output check and commit
  wrap every agent turn; their placement is locked by intent (sync before any
  turn or check, commit after every agent). `checks` entries are placed in the
  step list; absent entries mean today's rule (before each acceptance step).
- A *route* maps `<step>.<outcome>` (or `*.<outcome>` for any agent step) to a
  target: `next`, a step id, `fixTarget`, `park`, `done`, `finish`, `none`, or
  `exit.<result>` in core flows.
- A *rule-owned outcome* keeps its kernel rule, which does the bookkeeping
  (verdict, counters, pending checks, signal kind). Config passes it
  parameters only: `to`, `max`, `spent`. A plain target on a rule-owned key is
  a config error, so config cannot skip the bookkeeping.
- `fixTarget` is a step id or `upstream` (the requester's upstream cone, as
  DAG flows do today). Default: the first step in linear flows, `upstream` in
  DAG flows.
- A *bounded route* `{ to, charge, max, spent }` goes to `to` while the named
  budget has credit, else to `spent`.
- *Locked* rows cannot be changed by a project; the loader rejects them.

Config files: task flows, consult and PM in
[samples/flow-config/process.yaml](samples/flow-config/process.yaml); core
flows in the same shape in [core.yaml](samples/flow-config/core.yaml); a
project file in [project-override.yaml](samples/flow-config/project-override.yaml).

## 3. Options

### O1. Status quo

Entire orchestration config today (orchestration keys of
[process.yaml](../../plugins/software-factory/config/process.yaml) and the run
config):

```yaml
flows:                     # per task type: ordered or all-`after` DAG of agent steps
  implement-review:
    steps:
      - { id: implement, prompt: implementer, alias: implementer, alternates: [implementer-b],
          escalation: { afterLaunches: 3, alias: implementer-strong }, followUp: { mode: de-novo } }
      - { id: qa, prompt: qa, alias: qa, qa: true, changeRequests: 2 }
      - { id: review, prompt: reviewer, alias: reviewer, review: true, changeRequests: 2 }
      - { id: adjudicate, prompt: adjudicator, alias: reviewer, adjudicate: last }   # optional
      - { id: resolve, prompt: steward, alias: steward }
    decide: { changeRequests: 2 }
architecture:
  reviewers: [plan-reviewer]
  architectReturn: on-technical-concerns          # or never
  flows:                                          # by launch reason, then parity
    - { when: [initial], steps: [{ id: architect }, { id: planreview }, { id: pm }] }
pm: { steps: [{ id: derive }] }
ingestion: [{ id: branch }, { id: front }, { id: infra, prompt: infra, alias: pm }]
hierarchy: { depth: 2 }
# run.yaml
limits: { planCheckRounds: 2, parkAmends: 1, steerDebounceSeconds: 30 }   # example values
onInfra: stop                                     # or wait-and-retry
aliases: { pm: { escalateTo: pm-strong } }        # the PM retry chain
```

Configurable: step order, aliases, alternates, escalation, follow-up mode,
per-step change-request bounds, two adjudication modes, consult step lists by
reason and parity, plan reviewers, PM stage steps, ingestion steps, hierarchy
depth, limits. Not configurable: any outcome's target, every reaction in the
kernel-step table, checks placement, plan rereads, PM attempts, wave end,
consult triggers.

**Verdict.** All four causes stay.

### O2. Refactor in place toward the flow model (recommended path)

Keep the reducer and the procedures, and move them into the flow model's
shape one behavior-preserving step at a time:

- The reducer's `apply*` functions become the named rules of the route
  table, keyed by `<step>.<outcome>`. Each reads its `to`, `max` and `spent`
  parameters from config; a plain target on a rule-owned key is rejected at
  load. Outcomes without bookkeeping (`checks.green`, `merge.ok`, `*.blocked`)
  are plain routes.
- One `rework(context, state, cause)` replaces the eight rework sites and
  resolves `fixTarget` (a step, or `upstream` for DAG flows).
- One `runLadder(mode, attempts)` replaces the four PM loops and reads
  `pm.ladder`; one `classifyRound()` answers the checker question for every
  caller.
- Core sequencing (launch, wave end, boundary, consult, plan review) moves
  into tables run by one driver, the drive mode of O6.

Code shapes: [samples/o2-refactor/refactor.ts](samples/o2-refactor/refactor.ts)
(type-checks against the kernel's types). Config: the same files as O6.

The route-table PoC (O6) is the reference: after each refactor step, the
refactored reducer and the PoC fold run side by side in the differential, and
both must match the previous reducer.

**Size.** Not measured. The rules already exist as `apply*` functions; the
added code is parameter reading, the route lookup and config validation. The
ladder runner saves little: the shared skeleton is about ten lines per copy
(*estimate*); its gain is one retry policy and attempts per mode. The 46
fields shrink only where `rework` makes a flag redundant.

**Verdict.** Recommended path. It delivers the configuration of O6 at about
today's size (*estimate*), with parity checked at every step. Cause 1 is reduced,
not removed.

### O3. XState v5 statecharts for every protocol

[XState v5](https://stately.ai/docs/xstate) (MIT, 30,671 stars, no
dependencies, 57 KB bundled). Every protocol is a machine from one shared
vocabulary ([samples/o3-xstate/vocabulary.ts](samples/o3-xstate/vocabulary.ts));
`machine.provide({ actors, guards, actions })` specializes a machine, the
library's equivalent of a subclass overriding named methods. Durable
protocols are folds of the pure `transition(machine, snapshot, event)` over
classified records; live protocols are actors invoking kernel work.

| Sample | Shows |
|---|---|
| [launch.ts](samples/o3-xstate/launch.ts) | iteration loop and wave end in today's order, gating-incident skips |
| [consult.ts](samples/o3-xstate/consult.ts) | consult compiled from `architecture.flows`, plan rereads |
| [pm-ladder.ts](samples/o3-xstate/pm-ladder.ts) | one ladder, per-mode actors via `provide` |
| [concern.ts](samples/o3-xstate/concern.ts) | concern disposition as a fold (synthetic events) |

**Measured.**

| PoC | Parity | Size | Speed |
|---|---|---|---|
| Task flow fold ([poc/task-statechart](poc/task-statechart/)) | Not reached: 30 mismatches on 75,148 records (noqa 14 of 2,958). Not covered: adjudication modes, DAG flows, no-progress fingerprints | 3,254 lines | 54–62 ms vs 2.3 ms for 5,000 records |
| Checker window fold ([poc/checker-statechart](poc/checker-statechart/)) | 0 mismatches in 129,044 comparisons; 10 history scenarios pass | 512 lines vs 117 replaced | — |
| Samples | 14 tests against stub actors, `tsc --strict` clean | launch 176, consult 156, ladder 137, concern 105 | — |
| Path enumeration on the task machine | Full context exceeds the traversal limit; a coarsened key gives 171 paths, all ending final or waiting | — | 105 ms |

**Verdict.** Reject. The rules move into guards and actions unchanged and the
machine adds states, events and serializers: bigger and slower folds. For
sequencing, today's wave-end code is 35 lines
([dispatch-end.ts:379](../../plugins/software-factory/src/kernel/dispatch-end.ts#L379))
against 176 for the sample, and STOP is taken between steps, which a loop does
with one check.

### O4. LangGraph.js graphs

Flows as `StateGraph`s: nodes are turns and kernel actions, conditional edges
are routes, task flows are subgraphs, a checkpointer persists state. Runnable:
[poc/library-probe/langgraph/langgraph-sample.ts](poc/library-probe/langgraph/langgraph-sample.ts).

```ts
const task = new StateGraph(TaskState)
  .addNode("implement", turn("implement"), { retryPolicy: { maxAttempts: 2 } })
  .addNode("review", turn("review"))
  .addNode("parked", () => ({}))
  .addEdge(START, "implement")
  .addEdge("implement", "review")
  .addConditionalEdges("review", (s) =>
    s.verdict === "approved" ? END : s.returns <= s.maxReturns ? "implement" : "parked")
  .compile({ checkpointer: recordStoreSaver });
```

| Measured | XState v5 | LangGraph.js |
|---|---|---|
| Installed packages | 1 | 22 |
| `node_modules` | 2.3 MB | 54.5 MB |
| Bundled sample | 57 KB | 1.13 MB |
| GitHub stars | 30,671 | 3,474 |

A checkpoint stores channel values per super-step, a second source of truth
beside the records. Parallel branches share super-steps while tasks start and
end independently over hours, so each task needs its own thread. The loop
bound is a recursion limit (default 25). A node retry reruns the whole node.

**Verdict.** Reject: it owns execution and persistence.

### O5. Durable workflow code

The flow is plain async code; each turn or kernel action is a journaled
`step()`; a relaunch replays the code against the journal. Runnable with
tests: [samples/o5-durable/task-flow.ts](samples/o5-durable/task-flow.ts).

```ts
for (let round = 1; ; round++) {
  for (const step of flow.steps.slice(from)) {
    await run.step(`${step.id}#${round}:sync`);
    const turn = await run.step<Turn>(`${step.id}#${round}:turn`);
    await run.step(`${step.id}#${round}:commit`);
    if (turn.verdict === "changes" && budget(step).take()) { from = fixTarget; continue round; }
  }
  return run.step(`merge#${round}`);
}
```

The test `changing the flow while a task is in flight breaks replay` shows the
cost: the factory reloads config per turn and promotes its own builds
mid-goal. Position-replay engines need version markers for every flow edit
(Temporal `patched()`, DBOS `DBOS.patch()`); step-ID engines (Inngest) run an
inserted step after later steps already completed. Temporal, Restate and
Inngest need a server; DBOS TypeScript needs Postgres; Vercel Workflow DevKit
needs its compiler transform; Mastra and `@effect/workflow` run in process
but keep their own snapshot store. A configured flow needs an interpreter
inside the workflow function anyway.

**Verdict.** Reject: the records already are the journal.

### O6. Rewrite as route tables with one interpreter

Every flow, task or core, is a table: steps, `<step>.<outcome>` routes,
budgets, rule-owned outcomes with parameters. One interpreter applies a
table in two modes:

```ts
// apply: the only transition function. Route lookup -> rule or target -> budget.
function apply(table: Table, s: State, o: Outcome): State;

// Fold mode, for state derived from records: task flow, checker window, concerns.
const state = records.reduce((s, r) => apply(table, s, classify(r)), initial(table));

// Drive mode, for sequencing: launch, wave end, boundary, consult, plan review, PM ladder.
async function drive(table: Table, s: State, run: StepRunner, stopping: () => boolean) {
  while (!s.end) {
    if (stopping()) return { ...s, end: "stopped" };   // the one STOP check
    s = apply(table, s, await run(s.at, s));           // existing kernel function per step
  }
  return s;
}
```

The concept is established: decision tables with a unique hit per input
([DMN](https://docs.camunda.io/docs/components/modeler/dmn/decision-table-hit-policy/)),
applied to an event-sourced fold (the
[Decider](https://thinkbeforecoding.com/post/2021/12/17/functional-event-sourcing-decider)
pattern: initial state, evolve, terminal). The interpreter is small kernel
code; O3 measured that a library adds lines here.

**Measured** ([poc/route-table](poc/route-table/)), same simulator, seed and
flows as O3:

| | Route table | XState (O3) | Today |
|---|---|---|---|
| Mismatches on 75,148 records (6 summary fields) | 0 | 30 | — |
| Lines | 2,430 incl. the shared classifier (2,233 before rule parameters) | 3,254 | 2,845, of which at most 2,314 deletable; 2,114 on the covered scope |
| Fold of 5,000 records | 4–6x `reduceTask` (5.8–12.4 ms) | 23–26x | 1.4–2.6 ms |
| State | 28 top-level fields (38 leaf) | context counters | 46 fields |
| Rework | one `rework` function, 8 causes | per transition | 8 sites in 5 files |

What the parity covers: `phase`, `round`, park kind, signal kind, verdict and
decide calls. Not compared yet: `launches`, `turns`, `commit`,
`gateLastCall`, `cleanlinessJustified`, signal evidence and park detail,
which dispatch, escalation and prompts read. Not run: adjudication modes, DAG
flows, no-progress fingerprints, and paths the simulator never generates
(recurring-tree empty diffs, the QA judged-tree skip, script-crash mirrors,
sync-signal save and restore, gate adjudications).

Rule parameters ([override.test.ts](poc/route-table/override.test.ts)): with
`fixTarget: implement` and `browser.changes: { to: style }`, the fold keeps
every piece of bookkeeping of the default route (verdict, counters, pending
checks) and differs only in position; past the bound it raises the same
signal kind as the default flow. `makeFlow` rejects `{ "qa.changes": "style" }`.
Adding the parameters cost 197 lines; the differential still reports 0
mismatches.

**Verdict.** The config model is proven: every package flow, every outcome
routed by table, 0 mismatches on the six compared fields, safe parameters. As a rewrite it is larger
than the code it deletes (2,430 vs at most 2,114 lines, before full outputs,
DAG flows and adjudication modes). Keep the PoC as the executable reference
for O2; use its drive mode for core sequencing.

### Rejected quickly

| Candidate | Why not |
|---|---|
| BPMN (`bpmn-engine`) | XML authored in a modeler; the engine owns execution state; 981 stars |
| Amazon States Language (`aws-local-stepfunctions`) | No persistence or resume; 20 stars |
| Rules engine | No explicit order or termination; priority and loops become hard to review |

## 4. Comparison

| | O1 status quo | **O2 refactor toward the model** | O3 XState | O4 LangGraph | O5 durable code | O6 route-table rewrite |
|---|---|---|---|---|---|---|
| Outcome routes in config, kernel steps included | no | yes, rules with parameters | yes, compiled | yes, generated edges | code only | yes, rules with parameters |
| Core and task flows in one shape | no | yes, tables | yes, machines | yes, graphs | yes, code | yes, tables |
| Task parity | — | checked per step against the reducer and the O6 reference | 30 mismatches | — | — | 0 on 6 fields |
| Task-flow code (lines) | 2,845; at most 2,114 deletable on the covered scope | about today's (*estimate*) | 3,254 | — | — | 2,430 |
| Restart | refold; ad hoc per call site | one reader per fact; flow pinned per task revision | one fold per protocol | checkpoint per super-step | replay; a flow edit breaks it | one fold per protocol; flow pinned per task revision |
| New dependency | none | none | 57 KB | 22 packages, 1.13 MB | server or DB | none |
| What a reviewer reads | code paths | tables and named rules | machine definitions | graph code | async code | tables and named rules |
| Main risk | current bug rate | the 46 fields shrink slowly | bigger, slower folds | owns execution | versioning of in-flight runs | larger than the code it deletes |

## 5. Recommended end design

```mermaid
flowchart LR
  R[(records)] --> C[one classifier: record to step.outcome]
  C --> T[task reducer: route table and named rules]
  C --> W[checker window reader]
  C --> K[concern disposition reader]
  T --> F[facts]
  W --> F
  K --> F
  F --> L[driver: launch and wave end tables]
  L --> B[driver: boundary, consult, plan review tables]
  B --> P[driver: PM ladder table]
  L --> D[dispatch scheduler]
  D --> X[executor: sync, turn, output check, commit, gates, merge]
  B --> X
  P --> X
  X --> R
```

**O2's path to O6's model.** The reducer stays and is reshaped in place: its
`apply*` functions become named rules keyed by `<step>.<outcome>`, with
parameters from config. Sequencing code becomes tables run by one driver.
No new library; no rewrite.

**Entire configuration.** Package defaults reproduce today; projects
override rows that are not locked.

- Task flows, consult, PM:
  [samples/flow-config/process.yaml](samples/flow-config/process.yaml). The
  default route table per step kind is the measured one
  ([poc/route-table/tables.ts](poc/route-table/tables.ts)).
- Core flows (launch, wave end with a slot after the epic checks, boundary
  with its ten consult triggers in today's order, checker, plan review, PM
  ladder): [samples/flow-config/core.yaml](samples/flow-config/core.yaml).
  Not measured; it states today's order and decisions in the table shape.
- A project file: a UI flow whose rework skips research and whose browser
  findings go back to the stylist, two plan reads, a one-attempt checker
  ladder, a smoke test at wave end:
  [project-override.yaml](samples/flow-config/project-override.yaml).

**Code plugins** are the named rules: kernel functions that own an outcome's
bookkeeping and take `to`, `max` and `spent` from config. They are today's
`apply*` functions, reshaped; the route-table PoC lists 24
([poc/route-table/rules.ts](poc/route-table/rules.ts)) and its README maps each
to the reducer lines it covers. A new rule is a kernel change, as a new
schema is today.

**Locked after the migration:** only an agent verdict parks; a forced
consult runs the checker status-only; merges are serial and gated; sync,
output check and commit wrap every turn; STOP never interrupts a running
turn; schemas are the kernel's.

**Intent fixes** (step 6 below) are real changes, not default flips: a `pm`
target needs a task state "awaiting PM judgment" that the scheduler skips and
the stall brief lists; the classifier must split an agent's own `failed`
from output still invalid after repair asks; each kernel park in §1 gets a
route to the decider or the PM.

### Edge cases

| Edge case | Mechanism | Today |
|---|---|---|
| `changes` on a last call (contract breach) | rule-owned `review.changes` raises the decider with today's signal kind | [derive-task-verdict.ts:276](../../plugins/software-factory/src/kernel/derive-task-verdict.ts#L276) |
| Reject below the bound is a change request; at the bound it parks (`86010ae72`) | rule `reviewReject` with `to` from config | `derive-task-reject.ts` |
| First charged red → decider; then gate fixes; then decider | rule `checksRed` | [derive-task-gates.ts:224](../../plugins/software-factory/src/kernel/derive-task-gates.ts#L224) |
| Red inherited or adjudicated as infra is not charged | classifier outcome `checks.infra` → `none` | gate coverage in `derive-task-gates.ts` |
| Zero-edit gate fix (`075463055`) | rule `productiveDone`: one reminder, then the decider | `derive-task-empty-diff.ts` |
| Recovery-sealed crash (`2c696b58c`) | the one classifier drops it for every reader | `isCountedRecord` at three call sites |
| Crash twice, overflow, breach | rules `crash`, `overflow`, `containment`; session choice stays in the executor (`354a858e2`) | `derive-task-turn.ts` |
| DAG rework replays the requester's upstream cone | `fixTarget: upstream`; `next` = first ready step | [derive-task-dag.ts:54](../../plugins/software-factory/src/kernel/derive-task-dag.ts#L54) |
| Decider approval resumes where the signal stopped (four resume kinds) | rule `decideApprove` | `SignalResume` in `derive-types.ts` |
| Flow edited or deleted while a task runs | the flow definition is pinned per task revision (hash on the revision's first record); edits apply from the next revision | derives as `implement-review`, cannot dispatch |
| Sticky checker referral (`5d0d30a22`) | one checker-window reader for every caller | four readers |
| Gate concern seen by the architect stays open (`e21d2423a`); unjudged concern not referred (`7b6306855`); one showing per evidence epoch (`b829ae23c`) | one concern-disposition reader | spread over `concern-*.ts`, `pm/holds.ts`, `context-pack/funnel.ts` |
| STOP during a turn | the driver checks STOP between steps only | 61 call sites |
| Gating incident skips steward, kept landing and checks but not stall; urgent steer at wave end | `when: notGatingIncident` on wave-end steps; `stall.urgentSteer` route | [dispatch-end.ts:379](../../plugins/software-factory/src/kernel/dispatch-end.ts#L379) |
| Background PM turn joined before wave exit (`a775f1cee`); separate tester holds (`ca5cdc690`) | scheduler and hold data, unchanged | `dispatch.ts`, `separate-hold.ts` |

### Migration

Each step deletes the code it replaces; the existing test suite passes at
every step.

0. **Harness.** Move the differential simulator into the kernel test suite.
   Extend it to deep-compare all 16 `TaskReduction` fields, to generate the
   paths it never reaches today (recurring-tree empty diffs, the QA
   judged-tree skip, script-crash mirrors, sync-signal save and restore, gate
   adjudications), and to cover DAG flows, adjudication modes and
   fingerprints. Gate: every branch of `derive-task-*.ts` hit. Decide on
   `legacyGateFixFollows` after checking in-flight goals for pre-decider
   records.
1. **Checker.** A differential of the live reader (`checkerRoundRouted`)
   against the record reader (`planCheckRouted`) on the rounds the
   boundary-gate tests write; settle each divergence as an intended change.
   Then one classifier and one window reader for boundary, wave end, resume
   and the epic pass; delete the per-site readers.
2. **Task rules.** One `rework` for the eight sites; the `apply*` functions
   keyed by `<step>.<outcome>` behind a route lookup; rule parameters `to`,
   `max`, `spent`; `fixTarget` including `upstream`; checks placement entries;
   config validation that rejects plain targets on rule-owned keys. After
   each sub-step the harness compares the reducer with its previous version
   and with the O6 reference; 0 mismatches to merge. Pin the flow per task
   revision. Delete the live re-decisions in `flow-result.ts` that the reducer
   already makes.
3. **PM ladder.** `runLadder` with four adapters and `pm.ladder`; keep it if
   the net diff is not larger.
4. **Concern disposition.** One reader with a differential against
   `openConcernIds`, `unresolvedConcernIds` and the funnel queries; delete the
   per-file disposition code.
5. **Driver.** Plan review (with `rereads`) and consult, then wave end and
   launch, as tables run by one driver; delete the sequencing STOP checks.
   Keep a step only if the table and driver are not larger than the code they
   replace, or if they add a capability listed in §2.
6. **Intent fixes** as above, each with its own tests.

**Not proven yet:** the driver on real code (step 5;
[core.yaml](samples/flow-config/core.yaml) is a table, not a port), the
concern reader (step 4), the size of steps 2 and 3.

## Evidence

Run from each folder with Bun 1.4.5: `bun install && bun test`.

| Folder | What it shows | Result |
|---|---|---|
| [poc/route-table](poc/route-table/) | Route-table fold vs `reduceTask`; rule parameters | 0 mismatches on 75,148 records (6 fields); 2,430 lines; 4–6x `reduceTask`; override test |
| [poc/task-statechart](poc/task-statechart/) | XState fold vs `reduceTask`, same simulator | 30 mismatches; 3,254 lines; 23–26x slower |
| [poc/checker-statechart](poc/checker-statechart/) | XState checker window vs the record queries | 129,044 comparisons, 0 mismatches; 512 vs 117 lines |
| [poc/library-probe](poc/library-probe/) | XState and LangGraph footprint; durable-execution engines | tables in its README |
| [samples/o3-xstate](samples/o3-xstate/) | Launch, consult, PM ladder, concern machines | 14 tests; `tsc --strict` clean |
| [samples/o5-durable](samples/o5-durable/) | Workflow code with a journal | 4 tests, incl. replay failure after a flow edit |
| [samples/o2-refactor](samples/o2-refactor/) | `rework`, `runLadder`, `classifyRound` | `tsc -p .` clean against kernel types |
| [samples/flow-config](samples/flow-config/) | Task, core and project config | parses as YAML |

Sizes are `cat <files> | wc -l` at `cedd3d34d`, in `src/kernel/`:

| Row | Files |
|---|---|
| Task reducer | `derive-task-{dag,decide,empty-diff,facts,gates,reduce,reject,state,turn,verdict}.ts`, `review.ts`, `pending-signal.ts`. Used outside the reducer: `review.ts` 210, `derive-task-facts.ts` 268, `pending-signal.ts` 53 |
| Task live settlement | `flow-result.ts`, `flow-step.ts`, `flow-context-step.ts` |
| PM ladder and routes | `pm/ladder.ts`, `pm/routes/*.ts` |
| Checker, boundary, consult | `plan-check.ts`, `plan-check-concerns.ts`, `plan-check-new-findings.ts`, `plan-check-types.ts`, `boundary.ts`, `boundary-checker.ts`, `boundary-gate.ts`, `boundary-tail.ts`, `architect-flow.ts`, `plan-review.ts` |
| Wave and dispatch | `dispatch*.ts` (15 files), `next.ts` |
| Launch, resume, recovery | `launch-*.ts` (13 files), `resume.ts`, `recovery.ts` |
| Concern dispositions and holds | `concern-*.ts` (7 files), `separate-hold.ts`, `pm/holds.ts`, `context-pack/funnel.ts` |

STOP call sites: `hasStopFile(` and `shouldStop()` in `src/kernel`, excluding
imports, definitions and comments. Rework sites: `stepIndex = 0` in
`derive-task-*.ts`.
