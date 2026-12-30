# Orchestration: one flow engine for all three legs

**Go with B, one merge and a shared gate runner.** [DESIGN](../DESIGN.md#orchestration)
records the decision. The code here is experimental, not the factory. The
[implementation order](#8-order-of-work) and the intent linked below take
precedence over the examples where they differ.

The reason to share the engine is that the legs all need to check a delivery,
ask for repairs and resume at the right step. The reducer must not schedule the whole goal:
forcing PM work to wait for the task graph would delay steers and concerns.
Keep those decisions outside the reducer. The line savings are estimates,
not acceptance criteria.

Kernel paths and baseline measurements refer to `plugins/software-factory/src/kernel/`
at `b743d010d`, comments included. Prototype results are for the cases in section 4.

The three legs are **architecture** (architect, second opinion, reviews),
**plan** (ingestion, PM, plan checker, wave and iteration end) and **task**
(developer, QA, reviewer).

## Summary

- **The opportunity.** Every leg answers the same two questions after a turn: is
  the output good, and what runs next. Each leg has its own code for both. That
  code is 15,022 lines: 9,150 for what runs next, 5,872 for checking outputs.
- **Decision.** One object per kind of output, with a `check` and a `decide`
  method, and one flow engine that every leg uses. A flow is a list of steps in
  config, and config also names who handles trouble.
- **Size: 15,022 lines become about 4,300** (*estimate*). The
  working core for all three legs is 619 lines
  ([poc/step-contract](poc/step-contract/)). The task comparison counted
  59,106 matching next positions before the first difference in each history.
  It did not compare side effects.
- **Git merges twice where once is enough.** The goal branch is merged into the
  task branch, then the task branch into the goal branch, with separate code. One
  merge does both: 2,108 lines become about 500 (*estimate*), with a tested core of
  98 lines ([poc/one-merge](poc/one-merge/)).
- **Gate runs** repeat one sequence in several places: 2,757 lines become about
  1,000 (*estimate*). Leases and other git code shrink by about a tenth
  ([section 6](#6-git-gate-runs-and-leases)).
- **All together** orchestration, git and leases go from about 61,000 lines to
  45,000 (*estimate*). The rest is prompts, records, processes and dispatch
  admission.
- **Behavior changes and prototype differences:** see
  [section 7](#7-behavior-changes). The prototypes do not implement all the decisions.

## 1. The same code, three times

| Leg | What runs next | Output check | Together |
|---|---:|---:|---:|
| Architecture | 1,150 | 389 | 1,539 |
| Plan | 4,033 | 3,165 | 7,198 |
| Task | 3,967 | 839 | 4,806 |
| Shared | – | 1,479 | 1,479 |
| **Total** | **9,150** | **5,872** | **15,022** |

Counted function by function. Prompt inputs, applying a PM decision, git and
gate runs are not included.

| Question | Architecture | Plan | Task |
|---|---|---|---|
| What is a step? | `ArchitectureFlowStep` | `PmFlowStep`, `IngestionStepConfig` | `FlowStep` |
| What runs next? | `runFlowSteps`, by step name | `runPmFlow`, `runStepList`, `runBoundary`, `waveEnd` | `reduceTask` and `next` |
| Is the output good? | `checks: StepCheck[]`, nine kinds | `checks`, a separate `pmCheck`, and a file check after the turn that never asks again | `expectation`, `lastCall`, `requireChangeSummary`, `requireFindingsForChanges` |
| The turn delivered nothing? | One retry in `architectTurnWithRetry` | Four PM retry loops; ingestion stops | Crash and empty-diff counters, then a settler agent |
| Who gets the work back? | `returnStepFindings`, once | Checker rounds and PM routes | Rework to step one, with 47 state fields |

All 17 places that start an agent already use one runner, `runAgentTurn`, which
asks again when a check fails. The `checks` list is a start on a shared check.
What is missing is one definition of an output and one engine for the steps.

## 2. Options

| Option | Shares output checks | Shares transitions | 15,022 lines become | Verdict |
|---|---|---|---:|---|
| A. One output object | yes | no | 11,400 *estimate* | First step of B |
| **B. One flow engine** | yes | yes | **4,300** *estimate* | **Chosen** |
| C. One base class per leg | partly | partly | about 13,400 *estimate* | Too little |
| D. Everything is a task | yes | yes | not sized | Later, on top of B |
| E. One nested flow for the goal | yes | yes | not sized | Does not fit work in parallel |

### A. One output object

Finish what `checks` started: a class per output holds the schema and the check,
and replaces the flags, the nine check kinds, `pmCheck` and the file checks. It
is safe and useful alone, but it leaves the larger half as it is.

### C. One base class per leg

An abstract leg with overridable methods for input, check, accept and retry. This
was tried on the four PM loops in a throwaway worktree: 2,051 lines became 1,832,
11% less, and the base class needed 12 overridable methods for four modes. The
loops are not the size; the separate rules are. The figure in the table applies
that 11% to all legs.

### D. Everything is a task

Architecture and plan runs become reserved tasks in the DAG, so dispatch, leases,
restart and the dashboard treat them like any other task. This would also remove
the wave end and the iteration loop as separate procedures. It changes dispatch
and the meaning of an iteration at the same time, and it needs option B first,
because a task must be able to run any flow. Decide after B.

### E. One nested flow for the goal

`goal: [ingestion, architecture, plan, report]`, where a step can be a whole
flow. It reads well, but a strict order does not match the factory: a steer or a
concern needs the PM while tasks are running, and epics run side by side. Option
B connects the legs by start conditions instead.

## 3. Recommended: one engine, one object per output

### The three legs in one config

This is the prototype's shorthand, not a shipped config. The lists order turns within a flow, not tasks within the DAG. The task graph can stay active while the scheduler starts a PM turn for a new event.

```yaml
steps:                       # a library; a step may extend another
  architect:  { prompt: architect, alias: architect, output: done, files: [plan.md] }
  opinion:    { prompt: review-architect, alias: plan-reviewer, output: opinion, optional: true }
  answer:     { extends: architect, prompt: architect-review-return, when: findings }

  pm:         { prompt: pm, alias: pm, output: pm }
  tasks:      { run: tasks, output: done }        # a kernel step: run the task graph
  plan-check: { prompt: plan-checker, alias: plan-checker, output: plan-check,
                changes: { max: 2, to: pm }, optional: true }

  implement:  { prompt: implementer, alias: implementer, alternates: [implementer-b],
                git: write, output: implement, repairs: true }
  qa:         { prompt: qa, alias: qa, git: write, output: qa, changes: { max: 2 } }
  review:     { prompt: reviewer, alias: reviewer, git: read, output: review, changes: { max: 2 } }

  resolve:    { prompt: resolve, alias: steward, git: write, output: implement }
  settle:     { prompt: stopped-task-settler, alias: reviewer, output: review, changes: { max: 2 } }

tries: 2                     # repair turns for red gates

# Never on the normal path: who takes a merge conflict, and who decides when stuck.
on: { conflict: resolve, stuck: settle }

flows:                       # the normal order of each flow
  architecture:     [architect, opinion, answer]
  plan:             [pm, tasks, plan-check]
  implement-review: [implement, qa, review]
```

| Key | What the prototype does with it |
|---|---|
| `output` | Checks the delivery and reads one of three decisions from it: pass, changes, end |
| `files` | Asks again when a required file is missing |
| `git: write` / `read` | Commits what the turn left, or drops it. `read` is the default |
| `repairs` | This step gets red gates, and change requests that name no `to`. Default: the first step |
| `changes: { max, to }` | Sends the work to an earlier step; after `max` it is a last call |
| `when: findings` | Runs the step only if an earlier one reported something |
| `optional` | Skips a step that cannot deliver, and shows it as not run |
| `alternates` | The next alias after a turn that delivered nothing. This is the PM's retry ladder too |
| `on` | Names the steps for a conflict and for a stuck flow, in flows that write code. A step of the flow works too |

The reducer does not recognize an agent by name. In this example `repairs`
selects the implementer for a red gate and `on.conflict` selects a separate
resolver. Config may name the same agent for both. A repair target must be
able to write and may be outside the normal order. A repair is not a review
change request; `changes.to` selects who answers those. The
[prototype config](poc/step-contract/flows.yaml) illustrates ten flows and a
custom one. Its loader ties gate repair to an in-list step and uses it as the
default change target. Those are prototype shortcuts, not requirements.

For the design, make the three targets explicit, for example
`on: { conflict: resolve, red: implement, stuck: settle }`. Set `red: resolve`
to use the same agent for both repairs without changing where review
findings go. This is a design example, not syntax the prototype accepts.

### One object per output

One class checks and interprets each kind of delivery. Config picks one
by name; a new class is a kernel change, as
[KernelSchemas](../intent/schemas-plan.md) requires.

```ts
abstract class Output {
  schema; gated = false; judges = false; edits = false; reports = false;
  check(raw, turn): string[] { /* schema, missing files, last call, then this.problems() */ }
  problems(outcome, turn): string[] { return []; }
  abstract decide(outcome): Decision;              // pass | changes | end
}

class PlanCheckOutput extends StatusOutput {       // example: natural iteration end
  judges = true;
  problems(o, turn) { return validatePlanCheck(turn.plans, o); }
  answer(o) {
    if (o.planCheck.verdict === "architect") return end("architect");
    return o.planCheck.followUps.length ? changes : pass;
  }
}
```

```text
Output
├── WorkOutput            task leg: any agent may end the task; a report
│   ├── ChangeOutput      the product is a change of the tree
│   ├── FindingsOutput    several reviewers report, a checker decides
│   └── VerdictOutput     reviewer, review checker, settler
│       └── QaOutput
└── StatusOutput          architect, PM, kernel steps
    ├── OpinionOutput     second opinion on the plan
    └── PlanCheckOutput
```

The engine moves on with what `decide` returns. No other code reads an outcome to
choose a next step.

**One reminder mechanism, not one retry policy.** Keep editable work through
reminders; dispatch reads the last accepted version. After reminders, try
a fresh context and then the next leg. Accept valid edits and raise each
remaining invalid item separately. A missing required decision still needs
an answer. A turn with no usage and no output is an infra retry, not a
reminder. A checker that cannot run or returns an unreadable report gets
one try on another leg, then is reported as not run, never as a referral.
See [DeliveryReminderEnforcement](../intent/iteration.md) and
[PlanCompletenessChecker](../intent/actors.md).

The prototype uses today's architecture outcome schemas. In the factory the
plan or closing report is markdown; check goal slug coverage except `ctxOnly`,
not the contents of the plan. The other architecture agents write markdown
too. A second opinion is advice to the author, not a veto or a routing schema
([MDPlanIsOnlyOutput](../intent/architect-chain.md)).

### How a flow moves

1. **Pass** advances. Run the applicable gates on changed trees before a judge
   needs them and before landing. A spike can write a PoC and still finish with
   a report, not a merge.
2. **Changes** returns to the configured earlier step. Only change requests
   spend that agent's bound. A reply without edits can be valid. An approved
   minor follow-up gets gates but no second review.
3. **End** carries a reason. Already done and moot are immediate. An
   implementer's blocked or do-not-integrate proposal skips QA and waits for
   the reviewer, if present. Agreement ends it; disagreement within the bound
   is a change request. Keep the proposal across restart. No kept branch
   lands without an explicit decision.
4. **Conflict or red gate after retry** interrupts the flow at once, including
   at landing. Send each to its configured repair step, outside review bounds.
   Resume at the interrupted point with gates for the resulting tree. QA (last
   agent without QA) judges each persistent or disputed failure with the log.
   A general approval, including a stuck-flow decision, is not that verdict.
5. **Stuck** is not an ending. Two consecutive crashes of a task step, an
   unusable delivery after recovery, an unresolved conflict or repeated lack
   of progress goes to the configured decision step. It may continue, request
   changes or end the task. Retry infrastructure faults without spending task
   bounds. Failure to get a decision is not a mechanical park.
6. **Integration** starts as soon as an approved task needs it. CI judges
   the up-to-date candidate; publication alone is serialized. A red goal
   branch goes immediately to the configured high-priority CI pipeline.
   There is no wave-end CI barrier or mandatory second steward turn.

### How the legs connect

The scheduler starts or resumes work from recorded events, not from a
standing condition such as “the plan exists”. Scope each event to the goal,
epic or task and the revision it concerns. A restart must neither lose the
event nor act twice on it.

| Work | When |
|---|---|
| Architecture | Initial planning or a consult at a boundary. An urgent steer drains the whole goal first; an interrupted iteration resumes without a consult. |
| PM | A plan is ready, or a steer, concern or stopped task needs attention. After the first plan, the PM can act while tasks are running. |
| Plan checker | Check follow-ups before admission. Only the natural iteration end sends work back against the round bound. A forced consult gets one status pass. In a saga check active epics before the parent. |
| Task | The DAG and admission allow it. A repair resumes that task, not the entire plan. |

STOP, drain, launch bounds, quotas and admission stay with the scheduler.
Plan-orchestration roles can be known to the kernel, not hard-coded into
the reducer ([AgentGroups](../intent/configuration.md)).

### A custom flow

A project adds a designer who may not change code but must deliver a mock-up, and
a browser check whose findings go to the styler instead of the implementer:

```yaml
flows:
  ui:
    - { id: design, prompt: ui-design, alias: researcher, git: read, output: implement,
        files: [design/mockup.html] }
    - implement
    - { extends: implement, id: style, prompt: ui-style }
    - { extends: browser, changes: { max: 1, to: style }, files: [shots/after.png] }
    - review
```

It needs the new prompt files, a task type that names the flow, and no code. A
project extends the architecture or the plan flow the same way, for example with a
risk scan before the PM. The prototype reports invalid change targets with the
flow, the step and the reason.

## 4. What the PoCs show

Run `bun install && bun test` in each folder. Both use the kernel's own code:
schemas, validators and records in one, the git layer in the other.

### [poc/step-contract](poc/step-contract/): 45 tests, about a second

| Check | Result |
|---|---|
| Package task flows | All eight load with today's prompts, aliases and bounds |
| Normal path of all flows | Only the steps in the list run |
| Task leg against `reduceTask`, 8,000 random runs | Same position 59,106 times, 2,222 of them at the settler or the conflict step |
| What was compared | Next position only, with finish mapped to merge and parked to ended. Each history stops at the first mismatch; the test classifies it, not the rest of the run. |
| Plan leg against today's `planCheckRouted` | Same referral for two verdicts with and without follow-ups, assuming the PM continues every follow-up |
| Architecture and plan flows | Second opinion answered only when it found something; checker sends work back at most twice; an optional step that cannot run is skipped |
| Output check | Ten outputs of three legs through one `check`, ten kinds of bad delivery refused |
| 20,000 random runs of all flows with failures | Each reached done, ended or held within 600 events; bounds held and merge required the current gated tree with the prototype's red flag clear |
| Custom flow on a real git worktree | A missing file is reported, read-only edits are dropped, write edits are committed |

### [poc/one-merge](poc/one-merge/): 4 tests, about 12 seconds

| Check | Result |
|---|---|
| 60 random histories against today's `merge --squash` | Same tree in all 33 clean cases, a conflict in the same 27 |
| The goal branch moves while the gates run | Merged and judged again, nothing lost, one commit per task |
| Three repos | A conflict leaves refs untouched; one concurrent move is retried successfully; no commit in the unchanged repo |
| Red gates | The goal branch does not move |

**What the tests do not establish:**

- [The comparison](poc/step-contract/contract.test.ts) normalizes phases
  and stops at a classified difference. It does not compare counters, pending
  approvals, applied PM edits, downstream effects or recovery across a config
  change. Architecture is scenario-tested. Start conditions, epics, launch
  accounting, plan revisions and PM task-file checks are outside the proof.
- [The fold](poc/step-contract/fold.ts) ends an unconfirmed proposal at once
  and lets any passing judge clear the whole red flag. [The loader](poc/step-contract/flow.ts)
  infers landing from write access. None implements the corresponding rules in
  section 3. [The record adapter](poc/step-contract/records.ts) resets a read-only
  worktree to `HEAD`, not the pre-turn commit if the agent made a local commit.
- The conflict scenarios check the next step, not whether further edits during resolution received the required review. The PoC's first-versus-second landing repair rule is not a substitute for the configured review policy.
- [The landing prototype](poc/one-merge/land.ts) reads the tree and infers
  the parent **after** judging, omits unchanged repos from the ref check and
  ignores a failed rollback. It does not recover a crash between moves. Keep
  the factory's journal and recovery, not this retry loop.

## 5. Size

| Part | Today | After (*estimate*) | What remains |
|---|---:|---:|---|
| Engine, loader, outputs | – | 619 (measured) | The PoC |
| Transitions: architecture | 1,150 | 150 | The order of epic passes |
| Transitions: plan | 4,033 | 1,000 | Start conditions, launch and wave bounds |
| Transitions: task | 3,967 | 500 | Launch counts, revisions, facts for prompts |
| Checks: shared | 1,479 | 500 | The self-check an agent runs in its folder |
| Checks: architecture | 389 | 100 | Validators, called from the output classes |
| Checks: plan | 3,165 | 1,000 | Task graph valid, started tasks untouched, every item answered |
| Checks: task | 839 | 450 | Gate adjudication |
| **Total** | **15,022** | **4,319** | |

The largest uncertainty is the plan row. Its checks exist because the PM edits live
task files, and then each of the four PM modes proves separately that the edits
match its answer. One PM output means one set of checks. MDPlanIsOnlyOutput also
says the kernel reads nothing out of the plan, so the checks that match tasks to
plan bullets go away.

## 6. Git, gate runs and leases

This code is not a flow, so the engine does not shrink it. Two parts of it do the
same job more than once.

| Area | Lines | After (*estimate*) | Factor |
|---|---:|---:|---:|
| Merging, both directions | 2,108 | 500 | 4.2 |
| Gate runs on a tree | 2,757 | 1,000 | 2.8 |
| Other git: worktrees, steward, cleanup, recovery | 9,000 | 8,400 | 1.1 |
| Leases and semaphores | 8,373 | 7,300 | 1.1 |

### One merge instead of two

Today a task meets the goal branch twice, with separate code:

| | Goal into task | Task into goal |
|---|---|---|
| When | Before every turn and check | At landing |
| Where | The task worktree | A scratch worktree, two slots |
| Command | `merge --no-edit` | `merge --squash` |
| Conflict | Left in the tree for the `resolve` turn | A second conflict path |
| Checks | Task gates | Merge gates, plus a comparison with an expected merge |

Capture each goal head and merge that exact commit into its task branch.
Record the resulting tree IDs **before** judging the combined candidate.
One squash commit per changed repo can publish those same trees directly.
Do not recalculate a parent with `merge-base` or read a new task `HEAD`
after CI: neither identifies the candidate the gates saw.

```mermaid
flowchart LR
  U[Sync captured goal heads into task branches] -->|conflict| C[Configured conflict repair]
  C -->|resolved| U
  U -->|clean| J[Judge the combined tree]
  J -->|red after retry| F[Configured gate repair and adjudication]
  F -->|repaired| U
  F -->|all failures accounted for| L
  J -->|ready| L[Journal and publish the judged trees]
  L -->|stale candidate after recovery| U
  L -->|all moves complete| D[Landed]
```

Gate runs can overlap. Serialize publication and recheck the whole set of
goal heads, including repos with no task changes. Journal each old and new
ref before the first move. Compare-and-swap forward and on rollback;
never reset over someone else's commit. A stale candidate goes back through
sync and CI, not through an unconditional ref update. A lock or I/O error is
not a stale head.

Git has no atomic transaction across repos. On interruption compare the
journal with actual refs: finish recording a completed landing, undo partial
moves still owned by this attempt, and retain evidence of any outside move
that prevents recovery. Do not mark the task done or retry over an unresolved
partial result. Keep checkout synchronization and
[landing recovery](../../plugins/software-factory/src/kernel/integrate/landing-recovery.ts).
Remove the second merge, its scratch slots and its preservation check only
when publication uses the exact judged trees.

### One way to judge a tree

Share gate execution and evidence, not the decision to integrate.
[Tree reuse](../../plugins/software-factory/src/kernel/gate-tree.ts) already
exists. Use the combined tree and the effective gate definition: a fast run
does not cover a slow gate. Keep logs and retries. Follow a pending remote
run by ID. Host failures retry alone; a pass alone is a note. An unfinished
or infra-only run is not a verdict.

The task's recorded cut tree answers “was this failing before the task?”,
not a later goal head. The optional cut run and a later lookup use the same
evidence. If test A was red at cut, test B failing in the same script is
still new. Keep failure identities, task-specific adjudication and links to
open repairs separate from the reusable result. See
[CiCdFailureAdjudication](../intent/continuous-integration.md).

### One count for leases

Every agent turn and script takes the same semaphore names twice: first in an
in-process pool, then in the machine-wide store
([chain-tier.ts](../../plugins/software-factory/src/kernel/agent/chain-tier.ts)).
Gates use only the store. This is a correctness problem more than a size problem:

- a turn can wait in two queues that use a different order;
- STOP does not end a wait in the in-process pool;
- dispatch asks the pool whether a start is possible, so it does not see what other
  processes hold.

[MachineWideSemaphores](../intent/semaphores-leases.md) asks for one count, and
the tiers of [NoDeadlocksSemaphore](../intent/semaphores-leases.md) hold only if
every acquisition goes through it. Give the
store a “take now or say no” call for dispatch. It must honor queued priority, nesting, resource reservations and backpressure. Remove the second queue, not those guarantees. Lease work is independent of the flow engine.

### What stays

- **Worktree create, repair and cleanup.** This code covers crashes, Windows locks
  and several repos.
- **Following the base branch.** This review does not change base-branch policy.
- **Heartbeats, nesting and resource minimums of leases.** Each covers a case intent
  names or a holder inside a container.

## 7. Behavior changes

### Accepted on 2026-12-29

| # | Change | Lines it removes (*audit*) |
|---|---|---:|
| 1 | Conflicts and retried red gates go immediately to independently configured repair steps. QA or the last agent judges persistent or disputed reds. | – |
| 4 | What a read-only agent leaves in the worktree is dropped | 205 |
| 5 | Only change requests count against a reviewer's or QA's bound | 35 |
| 7 | A flow is an ordered list; `after` goes away | 200 |
| 8 | The second opinion on the plan and its answer are ordinary steps | 250 |
| 9 | A plan check that cannot run is skipped, not sent to the architect | 50 |
| 10 | Every reminder turn keeps its edits, for all agents and not only the PM. Dispatch does not process them until they are repaired | 260 |
| 11 | A parked branch merges only by a decision, never by itself | 420 |
| — | CI and landing start for each approved integration without waiting for wave end. A red goal uses the configured CI pipeline, not a mandatory steward pass. | – |

### Rejected, and how the design follows

| # | Rejected as a fixed rule | What the design does |
|---|---|---|
| 2 | The flow's last agent replaces the settler | Config names the step under `on.stuck`; it may be the last agent or a separate one. |
| 3 | The author gets merge conflicts | Config names the step under `on.conflict`; it may be the author or a dedicated agent. |
| 6 | The flow stops counting crashes, empty turns and repeated trees | They stay, as signals, not mechanical task endings |

Change 12 removes the second merge comparison only when the published tree is the one that passed CI. The per-task squash commit stays.

### Intent updated on 2026-12-29

| Slug | Now says |
|---|---|
| [CiCdFailureAdjudication](../intent/continuous-integration.md) | A retried failure goes to the configured repairer; QA or the last agent judges each disputed or remaining failure |
| [ConfigurableFlowsAndOptions](../intent/configuration.md) | A flow is a list of steps in order, not a graph |
| [AgenticParkAndKeptBranches](../intent/task-flow.md) | The step that the config names for a stuck flow decides how the task ends |
| [PreTurnBranchSync](../intent/task-flow.md) | Independent conflict and gate repair targets; extra turns outside review bounds. Supersedes `WorkOnTip`. |
| [InfraRetry](../intent/harnesses-quota.md) | A fault is counted but never charged to the task; two crashes in a row go to the step for a stuck flow |
| [DeliveryReminderEnforcement](../intent/iteration.md) | Keep edits through repair. After reminders, try a fresh context and then the next leg. |
| [StewardMergeLadder](../intent/iteration.md), [GoalBranchAndSteward](../intent/actors.md) | CI and landing as soon as ready. No wave-end wait; the configured pipeline handles a red goal immediately. |
| [DefaultTaskFlow](../intent/task-flow.md) | Without a reviewer the last agent ends the flow, but a stuck flow still goes to the step that the config names |

### Prototype differences, not additional decisions

These observations from the reducer comparison do not override intent. In particular, an unchanged code tree does not mean a spike repeated its finding, and an infra failure cannot freeze a task.

| Baseline | Prototype |
|---|---|
| A second red merge wakes the settler | The repairing step gets `tries` turns, as for any red gate |
| Every settler call counts against its bound | Its change requests count, like change 5 |
| A settler that cannot run parks the task | The task is held with a message to the operator |
| An empty turn is reminded by the flow, with a second turn | The runner reminds it, like every other reminder |
| An unchanged tree is gated again | Its result is reused |
| A spike repeats by its text, other tasks by their tree | All repeat by their tree |
| After a crashed conflict step the settler's "go on" runs that step again | The merge is tried first, which leads to the same step |

## 8. Order of work

Migrate one leg at a time, taking its output checks with it. Remove each
old path in the same change. No second engine behind a flag.

| Order | Evidence needed before removing the old path |
|---|---|
| 1. Task | Compare next action, counters, pending decisions and side effects, including resume from older records. Explain differences by intent. Exercise reviewer confirmation across a restart, a reply without edits, a writable spike, separate conflict and gate repairers, and a partial red-gate verdict. |
| 2. Plan | Exercise a steer during active tasks, partially valid PM edits, checker outage, natural versus forced boundaries, launch limits and bottom-up epic checks. |
| 3. Architecture | Exercise code and delivery review before planning, markdown-only plan and closing report, one advisory return and both saga passes. |

Two changes can proceed independently of the leg migration:

- **Gate runner:** prove reuse across identical candidates, a new failure
  in an already red script, host retry, async resume and immediate goal CI
  while unrelated work is running.
- **One merge:** exercise conflicts at sync and landing, a moving head
  (including an unchanged sibling), interrupted publication, failed rollback
  and restart. Verify the committed tree IDs and parents, not just ref names.

If a leg needs the reducer to recognize one of its agents by name, reconsider
the boundary before migrating the next leg. Keep the comparisons as evidence,
not tests that pin shipped config or prompt wording.

## 9. Considered and dismissed

Measured at `cedd3d34d`. The code was removed from this folder; it is in git at
`b743d010d`.

### Keep the current code

Every edge case adds a flag or a counter in one leg and not in the others. The
orchestration files grew by about 4,100 lines in ten days while intent got
simpler.

### Configurable route table

Keep every rule, name it `<step>.<outcome>`, and set its target in config. A
prototype of the task leg matched the reducer on all 75,148 compared records and
took 2,430 lines to replace at most 2,114. With behavior fixed, a different
notation does not make the code smaller. It also puts a route for every step and
outcome into config, where three decisions are enough.

### XState statecharts

The rules move into guards and actions unchanged, and the machine adds states,
events and serializers. The task leg took 3,254 lines, was 23–26 times slower and
had 30 mismatches. The checker part took 512 lines instead of 117.

### LangGraph

It brings 22 packages and its own checkpoints, a second source of truth beside
the records. Its loop bound is a recursion limit, and a retry reruns a whole node.

### Durable workflow code (Temporal, DBOS, Inngest and similar)

The flow becomes plain code replayed against a journal. Editing a flow breaks
every run in flight, and the factory edits config and promotes its own builds
during a goal. Most engines also need a server or a database. The records already
are the journal.
