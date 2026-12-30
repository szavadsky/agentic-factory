# Orchestration: one flow engine for all three legs

Proposal, not a decision; nothing here is wired into the factory. Paths are
relative to `plugins/software-factory/src/kernel/`, sizes are lines at
`b743d010d`, comments included. A number is measured unless it is marked
*estimate*.

The three legs are **architecture** (architect, second opinion, reviews),
**plan** (ingestion, PM, plan checker, wave and iteration end) and **task**
(developer, QA, reviewer).

## Summary

- **The opportunity.** Every leg answers the same two questions after a turn: is
  the output good, and what runs next. Each leg has its own code for both. That
  code is 15,022 lines: 9,150 for what runs next, 5,872 for checking outputs.
- **Proposal.** One object per kind of output, with a `check` and a `decide`
  method, and one flow engine that every leg uses. A flow is a list of steps in
  config, and config also names who handles trouble.
- **Size: 15,022 lines become about 4,300, 3.5 times less** (*estimate*). The
  working core for all three legs is 619 lines
  ([poc/step-contract](poc/step-contract/)). On the task leg it stands at the same
  step as today's `reduceTask` in 59,106 compared positions, settler and conflict
  turns included.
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
- **Decided on 2026-12-29:** the behavior changes in
  [section 7](#7-behavior-changes). Intent is updated. Implementation has not
  started.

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
| **B. One flow engine** | yes | yes | **4,300** *estimate* | **Recommended** |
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

| Key | What the kernel does with it |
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

The kernel knows no author, resolver or settler. Config says which step answers
which problem: `on: { conflict: implement, stuck: review }` gives conflicts to the
author and lets the reviewer decide, with no other change. The shipped config and
prompts support both ways for conflicts. `role`, `escalation`, `followUp`, `semaphores`, `timeouts` and the
repair prompts stay as they are. All of this for the ten flows is 84 lines of config
([flows.yaml](poc/step-contract/flows.yaml)); the eight task flows alone take 158
today.

### One object per output

Everything the kernel knows about a kind of output is one class. Config picks one
by name; a new class is a kernel change, as
[KernelSchemas](../intent/schemas-plan.md) requires.

```ts
abstract class Output {
  schema; gated = false; judges = false; edits = false; reports = false;
  check(raw, turn): string[] { /* schema, missing files, last call, then this.problems() */ }
  problems(outcome, turn): string[] { return []; }
  abstract decide(outcome): Decision;              // pass | changes | end
}

class PlanCheckOutput extends StatusOutput {       // the whole plan checker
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

**Reminders, the same for every agent.** When `check` finds a problem, the runner
asks the same agent again with those lines. Everything the turn edited stays; there
is no rollback. Dispatch works from the last accepted state, so it does not see the
edits until the whole turn passes. When the reminders are spent, the repair is asked
once more in a fresh context, then on the next alias. After that the valid edits are
accepted and each invalid one becomes a concern
([DeliveryReminderEnforcement](../intent/iteration.md)).

The PoC uses the outcome schemas the architecture leg has today.
[MDPlanIsOnlyOutput](../intent/architect-chain.md) wants plain markdown there
instead. That is one more output class, which checks the file and always passes;
the `answer` step then runs whenever the opinion file is not empty. The engine
does not change.

### How a flow moves

The normal path is only the list: `implement → gates → qa → review → merge`. A test
pins that neither the settler nor the conflict step runs on it, for every flow.

1. **Pass** goes to the next step. In a flow that writes code, a new tree is gated
   before a judging step or the merge reads it.
2. **Changes** goes to `changes.to`, at most `max` times. After that the check
   refuses a change request, so the step accepts or ends the flow.
3. **End** stops the flow with a reason: blocked, moot, already done, do not
   integrate, or "architect" from the plan checker.
4. **Red gates** go to the repairing step first, so a compile error never costs a QA
   turn. What stays red after `tries` turns, or what that step calls "not ours",
   goes to QA or the next judge with the log. At landing, where no judge follows, it
   goes to the settler. No red tree merges unless one of them accepts it.
5. **A conflict** goes to the `conflict` step, and the flow goes on where it was. If
   it conflicts again right after that, the flow is stuck.
6. **A flow is stuck** when a step crashes twice, delivers no usable outcome,
   changes nothing without a reason, leaves a tree it left before, or when the merge
   fails for another reason. The `stuck` step decides: go on, send the work back, or
   end the task.
7. The first repair at landing merges without a second look, the next one is judged
   again. This is today's behavior.
8. If the `stuck` step cannot deliver either, the flow is held with one message to
   the operator. The architecture and plan flows have no such step and are held at
   once.

The state has 16 fields and is folded from the records, so a restart continues where
the records end, in every leg.

### How the legs connect

A flow starts when its condition holds and it is not already running for the same
goal or epic. `architecture.flows[].when` works like this today; the plan flow gets
the same key.

| Flow | Starts when |
|---|---|
| Architecture | There is no plan, the plan flow ended with "architect", an urgent steer arrived, or the goal looks done |
| Plan | The plan changed, a steer or a concern waits, or a task stopped |
| Task | Its dependencies are done and dispatch admits it |

These conditions replace the consult gate, the checker referral readers and the
order of recovery stages at wave end. Launch bounds, STOP, drain and infra waits
stay in the loop that starts flows.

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
risk scan before the PM. The loader refuses a flow that cannot work and names the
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
| Where the two part | Only for the ten reasons listed in [section 7](#7-behavior-changes) |
| Plan leg against today's `planCheckRouted` | The architect is asked in the same cases, for each verdict with and without follow-ups |
| Architecture and plan flows | Second opinion answered only when it found something; checker sends work back at most twice; an optional step that cannot run is skipped |
| Output check | Ten outputs of three legs through one `check`, ten kinds of bad delivery refused |
| 20,000 random runs of all flows with failures | Every run ends, every bound holds, only an agent ends a task, no ungated or unaccepted red tree merges |
| Custom flow on a real git worktree | A missing file is reported, read-only edits are dropped, write edits are committed |

### [poc/one-merge](poc/one-merge/): 4 tests, about 12 seconds

| Check | Result |
|---|---|
| 60 random histories against today's `merge --squash` | Same tree in all 33 clean cases, a conflict in the same 27 |
| The goal branch moves while the gates run | Merged and judged again, nothing lost, one commit per task |
| Three repos | All land or none; one that moves meanwhile rolls the others back; an unchanged one gets no commit |
| Red gates | The goal branch does not move |

**Not covered:** start conditions, epics, launch counts, plan revisions, the
acceptance of single red gates, the PM's checks on task files, recovery from a crash
between two ref moves, and the rule that a conflict turn which edits other files
goes back to review. Neither covers the reviewer's confirmation of "blocked" and
"do not integrate" ([TaskFlowEndings](../intent/task-flow.md)): the PoC ends at
once. The architecture leg is tested by scenarios, not against today's code.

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

The second merge is not needed. After the goal head is merged into the task branch
and the gates are green, the tree of the task branch *is* the result. Landing is one
commit of that tree on top of the goal head, and a ref move that fails if the goal
branch moved meanwhile:

```mermaid
flowchart LR
  U[merge goal head into the task branch] -->|conflict| C[the step named in on.conflict]
  C --> U
  U --> J[judge the tree]
  J -->|red| F[flow rules 4 and 6]
  J -->|green| L[commit that tree on the goal head]
  L -->|goal branch moved| U
  L --> D[landed]
```

- The same function serves turns, checks, the steward, a new worktree and landing,
  for the primary repo and its siblings.
- A conflict can only appear in the task worktree, so there is one place to resolve
  it and one step in config that does.
- The gates have already judged exactly the tree that lands.
  [TreeKeyedGateCache](../intent/checks.md) asks for this.
- The squash, the scratch worktrees and their slots, the clean-resolve path, the
  separate sibling and steward merges, and `preservation.ts` have no job left.

The goal branch still gets one commit per task, and several repos still land
together or not at all.

### One way to judge a tree

"Run the gates, mark host faults, free disk space and retry, rerun the reds, let the
infra agent judge, write the record" is written out three times in full: for the
task tree, the merged tree and the goal head. The base commit, the fresh worktree
cut and the slow-gate tester each have a partial copy with their own rules. One
`judgeTree(tree, options)` replaces them.

With the result stored by tree, "was this gate red before the task" is a lookup of
the base tree. Most of `baseline*.ts` and `cut-gates.ts` exists to answer that
question from different records.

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
store a "take it now or say no" call for dispatch and delete the pool, its own
backpressure and the slot swapping: about 650 lines less. Another 400 go with
`joinOwner`, which only this repo's test setup uses, old table migrations and two
copies of the acquire code in scripts.

### What stays

- **Worktree create, repair and cleanup.** This code covers crashes, Windows locks
  and several repos.
- **Following the base branch.** Intent does not mention it, but without it an
  operator's fix on `main` never reaches the tasks. Keep it and add a line to
  intent.
- **Heartbeats, nesting and resource minimums of leases.** Each covers a case intent
  names or a holder inside a container.

## 7. Behavior changes

### Accepted on 2026-12-29

| # | Change | Lines it removes (*audit*) |
|---|---|---:|
| 1 | Red gates go to the repairing step first; QA or the next judge gets what stays red | – |
| 4 | What a read-only agent leaves in the worktree is dropped | 205 |
| 5 | Only change requests count against a reviewer's or QA's bound | 35 |
| 7 | A flow is an ordered list; `after` goes away | 200 |
| 8 | The second opinion on the plan and its answer are ordinary steps | 250 |
| 9 | A plan check that cannot run is skipped, not sent to the architect | 50 |
| 10 | Every reminder turn keeps its edits, for all agents and not only the PM. Dispatch does not process them until they are repaired | 260 |
| 11 | A parked branch merges only by a decision, never by itself | 420 |

### Rejected, and how the design follows

| # | Rejected | What the design does |
|---|---|---|
| 2 | The flow's last agent replaces the settler | The settler stays, as the step config names under `on.stuck` |
| 3 | The author gets merge conflicts | The `resolve` step stays, as the step under `on.conflict`. The duplicate git code is solved by one merge instead |
| 6 | The flow stops counting crashes, empty turns and repeated trees | They stay, as rule 6 in [section 3](#how-a-flow-moves) |

Change 12, dropping the comparison after a clean squash, needs no decision any more:
with one merge there is nothing to compare.

### Intent updated on 2026-12-29

| Slug | Now says |
|---|---|
| [CiCdFailureAdjudication](../intent/continuous-integration.md) | A failed gate goes to the implementer; what stays red, or is not his, is judged by QA |
| [ConfigurableFlowsAndOptions](../intent/configuration.md) | A flow is a list of steps in order, not a graph |
| [AgenticParkAndKeptBranches](../intent/task-flow.md) | The step that the config names for a stuck flow decides how the task ends |
| [PreTurnBranchSync](../intent/task-flow.md) | A conflict goes to the step that the config names for it. `WorkOnTip` said the same and is merged into this slug |
| [InfraRetry](../intent/harnesses-quota.md) | A fault is counted but never charged to the task; two crashes in a row go to the step for a stuck flow |
| [DeliveryReminderEnforcement](../intent/iteration.md) | A reminder rolls nothing back, dispatch waits for the repair, and the last try is in a fresh context |
| [StewardMergeLadder](../intent/iteration.md), [GoalBranchAndSteward](../intent/actors.md) | A conflict is resolved at once by the step that the config names; the steward at wave end only turns a red goal branch green |
| [DefaultTaskFlow](../intent/task-flow.md) | Without a reviewer the last agent ends the flow, but a stuck flow still goes to the step that the config names |

### Smaller differences that remain

The comparison with `reduceTask` found these beside changes 1 and 5. They follow from
the simpler rules and can each be reversed.

| Today | Proposed |
|---|---|
| A second red merge wakes the settler | The repairing step gets `tries` turns, as for any red gate |
| Every settler call counts against its bound | Its change requests count, like change 5 |
| A settler that cannot run parks the task | The task is held with a message to the operator |
| An empty turn is reminded by the flow, with a second turn | The runner reminds it, like every other reminder |
| An unchanged tree is gated again | Its result is reused |
| A spike repeats by its text, other tasks by their tree | All repeat by their tree |
| After a crashed conflict step the settler's "go on" runs that step again | The merge is tried first, which leads to the same step |

## 8. Order of work

Each step deletes what it replaces, in the same change.

| # | Step | Net lines (*estimate*) | Done when |
|---|---|---:|---|
| 1 | Output classes; all 17 agent starts pass an output instead of flags | −3,650 | No flag, check kind or file check is left outside the classes |
| 2 | Task leg on the engine | −3,000 | The PoC comparison runs as a kernel test; differences are only those of section 7 |
| 3 | Architecture leg on the engine | −1,000 | `architect-flow.ts` and `plan-review.ts` have no step names |
| 4 | Plan leg on the engine, one PM output instead of four modes | −3,000 | Start conditions pass the existing consult-gate and wave-end scenarios |
| 5 | One merge | −1,600 | Nothing merges into the goal branch; landing only commits a judged tree |
| 6 | One `judgeTree` for all gate runs | −1,750 | Base, cut, task and goal-head runs share one function and one record |
| 7 | One count for leases | −1,050 | No semaphore is taken outside the store; STOP ends every wait |
| 8 | Change 11 and duplicate worktree helpers | −600 | One removal function, one listing |

Steps 5 to 8 do not depend on the engine and can run beside it. Step 5 is the best
start: it is small, proven and removes a whole path.

Step 2 deletes or rewrites 12 test files (3,291 lines) that pin the rules it
changes. Tasks in flight continue: finished ones are recognized before the fold runs,
and the others resume at the step their records lead to.

**Stop conditions.** Stop after step 2 if the task leg, engine included, is above
1,200 lines, or if the engine needs a flag that names a role or a leg. Stop before
step 4 if step 3 needed changes to the engine's rules.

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
