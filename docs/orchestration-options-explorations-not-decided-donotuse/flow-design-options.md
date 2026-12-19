# Factory flows: what should be configurable?

[Factory intent](../../INTENT.md) and kernel at `78b79e1`. A is supported today. A+, B, C and D are design choices. Their default configuration must run the same work, in the same order, against today's artifacts. Project examples opt into additional behavior.

## Recommendation

**Start with A+; use C for decisions with more than one plausible return path.** Keep the scheduler, records and git code. Put one decision in one place, then make its variable parts data. A browser QA request, a red gate and an empty diff should all be able to return to the UI author without repeating research. That takes one fix target. If browser QA returns to the UI stylist but automated QA returns to the implementer, each outcome needs its own target.

1. **Remove duplicate code first.** Share fix targeting across verdicts and mechanical failures. Collapse four PM retry loops. Classify checker evidence once; keep the different wave, boundary and restart actions visible side by side.
2. **Expose the small choices now.** Named fix target, bounded plan rereads, attempts per PM mode. Keep existing YAML. The first two cover the common task and architect requests without a graph compiler.
3. **Use the same bounded rows for core and project flows where outcomes branch.** Use typed recipes (B) as short forms for common rows, not a second runtime. Prefer plain TypeScript and YAML (C) over XState (D) for flat decisions. Use D only where nested interrupts replace enough handwritten state to pay for the adapter.

A bug in today's behavior and a missing configuration option need different treatment. **Don't make mechanical parking configurable.** Preserve it when comparing against the current code, then fix it separately for every flow. Only an agent should decide to park.

## What the code actually lets a project change

Paths below are relative to [the kernel](../../plugins/software-factory/src/kernel/) unless noted. Compare the [shipped process](../../plugins/software-factory/config/process.yaml), [operator guide](../../plugins/software-factory/skills/run-factory/config.md) and [configuration intent](../../intent/configuration.md). There are already several interpreters, not one hardcoded pipeline.

| Area | Data today | Decision still in TypeScript |
|---|---|---|
| Ingestion | Class-filtered prompt steps; branch first, one front. | Completion/adoption of products, triage fast paths and upscope. [Schema](../../plugins/software-factory/src/kernel/config/flow-schema.ts#L66), [recovery](../../plugins/software-factory/src/kernel/recovery.ts#L41). |
| Task | Type → flow, kind, `nogit`, ordered steps or all-explicit `after`, schema/path, aliases, follow-up, escalation, semaphores, QA/review/adjudication, per-step and decide bounds. | Flags and adjacency select behavior. `changes` rewinds a linear sequence, DAG settlement chooses the request's upstream cone. No general outcome → target mapping. `resolve`, `checks`, `decide` aren't ordinary author steps. [Schema](../../plugins/software-factory/src/kernel/config/flow-schema.ts#L131), [verdict](../../plugins/software-factory/src/kernel/derive-task-verdict.ts#L308), [DAG](../../plugins/software-factory/src/kernel/derive-task-dag.ts#L48), [decider](../../plugins/software-factory/src/kernel/pending-signal.ts#L12). |
| Architect | Reason/parity lists, custom turns, pack preparation, shared architect session, reviewers, `on-technical-concerns` or `never`. | One architect entry, PM last, ordered walk, saga passes; changed plans reviewed epic-first, one owner return per eligible review, outstanding custom findings flushed before PM. No general bounded review DAG. [Selection](../../plugins/software-factory/src/kernel/architect-flow.ts#L67), [walk](../../plugins/software-factory/src/kernel/architect-flow.ts#L359), [return](../../plugins/software-factory/src/kernel/boundary-tail.ts#L266). |
| PM | Extra turns around one `derive`; local alias chain via `escalateTo`; park-amend limit. | First + de novo retry per tier. Restore rejected edits, retain valid edits despite baseline defects, distinguish escalated questions from outages. Derive, steering, stall/concerns and checker routing aren't one configurable PM list. [PM schema](../../plugins/software-factory/src/kernel/config/pm-schema.ts), [ladder](../../plugins/software-factory/src/kernel/pm/ladder.ts#L62), [stall](../../plugins/software-factory/src/kernel/pm/routes/stall.ts#L153). |
| Checker and coordination | Checker prompt/alias, `limits.planCheckRounds` (default 2), depth and parallel-epic flag, launch limits, infra handling. | Eligibility, scope, status-only vs follow-ups, accepted routes, dispatch re-entry, sticky referral and consult gate. [Wave end](../../plugins/software-factory/src/kernel/dispatch-end.ts#L184), [boundary](../../plugins/software-factory/src/kernel/boundary-checker.ts#L257), [gate](../../plugins/software-factory/src/kernel/boundary-gate.ts#L129), [resume](../../plugins/software-factory/src/kernel/launch-phases.ts#L129). |
| Funnel | Task reviewers, prompt calibration, steer debounce (also used for concerns), separate-tester hold cap. | Identity, evidence, ownership, batch selection, failed-batch suppression, hold expiry, audience and what was shown. [Polling](../../plugins/software-factory/src/kernel/dispatch-concerns.ts#L198), [dispositions](../../plugins/software-factory/src/kernel/concern-dispositions.ts#L1), [pack](../../plugins/software-factory/src/kernel/context-pack/funnel.ts#L9). |

**Where to reduce code.** Five files `derive-task-{reduce,state,verdict,decide,dag}.ts` span 1,213 lines. `dispatch-end.ts`, `boundary-checker.ts`, `boundary-gate.ts` and `plan-check.ts` span another 1,510. These counts include comments, I/O and validation. Target decisions split across files. For example [live rejection settlement](../../plugins/software-factory/src/kernel/flow-result.ts#L232) already calls the reducer again to discover whether it parked. Extend that single ownership rather than building a second interpreter beside it.

### Intent gaps versus deliberate protections

- **Clear gap:** [ConfigurableFlowsAndOptions](../../intent/configuration.md) requires outcome routing, not only sequencing. `iterateAuthor` is a useful exception, not a general mechanism. [AdvisoryPlanReview](../../intent/actors.md) explicitly allows more than one architect turn. Existing step insertion stays.
- **Mechanical parking:** [settleDecideBound](../../plugins/software-factory/src/kernel/derive-task-state.ts#L166) sets `parked` when calls run out with a pending signal. [Missing or invalid decide output](../../plugins/software-factory/src/kernel/derive-task-decide.ts#L39) can park too. A later PM stall decision does not make the original reason an agent verdict. The PM already sees [undecided parks](../../plugins/software-factory/src/kernel/dispatch-holds.ts#L198). Replace the mechanical status with `pendingPM`: retain the branch and evidence, stop redispatch of that task, leave independent work eligible and send the same single stall decision. No auto-landing as a parked branch while judgment is outstanding. A negative last-call verdict still parks; a failed PM ladder reports an unresolved blockage, not another park.
- **Missing referral evidence:** today's pack accepts an `architect` disposition, `plan-checker` send-on for repeated upscope, or an upward subarchitect report. The filter checks disposition rather than a checker decision for this evidence. The [checker schema](../../plugins/software-factory/src/kernel/types/outcome.ts#L172) has a global verdict and per-item `resolve/task/reopen`, not per-item referral. Record the item, evidence and deciding role for each required [funnel](../../intent/concerns-remarkables.md) stage.
- **Keep fixed:** the [kernel's schema vocabulary](../../intent/schemas-plan.md), ownership, read-only reviewers, branch safety, resource admission, no consult mid-wave, forced checks without new work, and the difference between interruption and boundary relaunch.

## Regression cases that should decide the design

These fixes supply migration cases.

| Trigger and failure | Fix in history | What the replacement must represent |
|---|---|---|
| A gate fix made no edits and could send the identical red tree back through checks. | `075463055` tracked the empty-fix streak and gate evidence: one reminder, then a signal. | A technical retry, a valid reply without edits and a no-progress loop need different outcomes. |
| An author disputed a numbered concern. A flat dismissal could retire the wrong evidence indefinitely. | `c231bdef1` tied dismissal to the reply and the reviewer's explicit agreement; a fresh raise can reopen. | Preserve finding identity through QA and gate retries. |
| Two independent tester holds excluded each other's repair tasks. | `ca5cdc690` exempted a fix for any active separate hold from the other separate holds. | Check progress across the set of holds, not each in isolation. |
| A later clean checker round could erase an earlier referral. | `5d0d30a22` retained the routing obligation across the consult window. [Regression](../../plugins/software-factory/test/kernel/boundary-gate-sticky.test.ts#L20). | Continued work and a pending technical decision may coexist. |
| A failing gate disappeared when the architect saw it. | `e21d2423a` excluded gates from the architect's automatic disposition. | Seeing evidence is not resolving it. |
| A readable stale graph edge on resume manufactured a digest, PM and architect detour despite ready work. | `0044cc636` narrowed repair to unreadable artifacts. | A graph finding is not a corrupt file; ordinary resume is not a consult reason. |
| A dead launch left an unfinished checker or architect record. Sealing it could spend a round or reset the window. | `2c696b58c` distinguished recovery seals from real turns. [Regression](../../plugins/software-factory/test/kernel/plan-check-checker-5.test.ts#L408). | Ended, counted, delivered and accepted are different facts. |
| A blocking CI incident could consult inline; checker exhaustion, advisory cases and scope got entangled. | `e960bb358` routed through a budgeted boundary and separated advisory recovery. | A budget is permission, not a trigger. Preserve the reason, drain scope and pending referral separately. |
| An open, unjudged concern could appear in the architect pack. | `7b6306855` required referral and kept unresolved lower work below. | Visibility, ownership and permission to wake the architect are different. |
| A repeated referral chain could outlive its origin; an alias's closure could release a still-live root hold. | `f72769c9b` closed forward chains; `a775f1cee` protected the root in the reverse direction. | Directed provenance, not one undifferentiated set of equal IDs. |
| Waiting on a PM turn serialized ready work. Ending the wave before it settles reads stale state. | `a775f1cee` tracked one background PM, joined before wave/terminal exit and refreshed holds. | Overlap independent work, then join and re-read. This isn't a linear `await PM; dispatch` edge. |

Centralize evidence classification first. Otherwise dispatch, restart and the boundary can feed different events to the same state machine.

## A. Keep the current interpreters

The kernel controls admission and stops throughout. Projects replace the lists marked `[]`.

```text
preflight → recover → new/unfinished front: ingestion[] → trivial same session → stop
                                                   ↳ task → task flow → finish or upscope
                                                   ↳ bigger / upscope → first consult
                    → work resume → repair if needed → waves or owed boundary
                    → stopped at boundary → checker/status → consult
consult gate → pack → architecture.flows[reason,parity] → done/blocked or pm.steps[]
  architect = reports up / owner decision / directions down
  planreview = reviewers[] / optional planreturn; derive = PM ladder → DAG
waves = poll steers + concerns beside admission → tasks from DAG → serialized landings
  task = flows[type.flow].steps[] + checks / verdict rewind / decide / resolve / finish
  wave end = join PM → steward as needed → stall PM → eligible kept work → checker
  natural checker → PM routes → continued work back to waves; otherwise gate
  forced drain → status only where a plan exists → boundary; launch stop → save/exit
```

This `.factory/process.yaml` override uses the existing vocabulary. It inherits the package's type groups, boundary bindings, prompts and other flows. Objects merge, lists replace. The run config separately supplies aliases and `limits`.

```yaml
ingestion:
  - { id: branch }
  - { id: front }
  - { id: infra, prompt: infra, alias: pm, deliverable: gate commands and status }
  - { id: scout, prompt: scout, alias: pm, when: [bigger], deliverable: code map }
architecture:
  reviewers: [plan-reviewer]
  architectReturn: on-technical-concerns
  flows:
    - when: [initial]
      steps: [{ id: architect }, { id: planreview }, { id: pm }]
    - when: [concerns, iteration-done, steer, relaunch]
      steps:
        - { id: architect }
        - { id: codereview, prompt: codereview, role: codereviewer, alias: architect, session: architect, deliverable: code review findings }
        - { id: planreview }
        - { id: pm }
pm: { steps: [{ id: derive }] }
hierarchy: { depth: 2, allowParallelArchitectFlows: false }
flows:
  ui:
    steps:
      - { id: implement, prompt: implementer, alias: implementer, schema: implement }
      - { id: browser, prompt: browser-qa, alias: qa, qa: true, changeRequests: 1 }
      - { id: qa, prompt: qa, alias: qa, qa: true, changeRequests: 2 }
      - id: review
        prompt: reviewer
        alias: reviewer
        review: true
        changeRequests: 2
        followUp: { mode: de-novo }
      - { id: resolve, prompt: steward, alias: steward }
    decide: { changeRequests: 1 }
taskTypes:
  ui: { flow: ui, kind: development, group: delivery, schema: outcome, useWhen: UI changes }
```

**Best case:** projects mostly add steps or tune limits. No graph migration, new package or replay compatibility risk. Consolidate duplicate decisions without changing the config format. **Limit:** `after` controls readiness, not arbitrary return targets, budget ownership or a new PM failure route.

## A+. Targeted fields on the existing flows — implement first

Keep the entire launch, coordination and task-type configuration in A. Add three fields. Here is the complete difference for that project; `steps` replaces the UI list to insert a research step. The project supplies its prompt. The research step reads a fixed input; it is not a review or an acceptance vote.

```yaml
flows:
  ui:
    fixAt: implement
    steps:
      - { id: facts, prompt: research, alias: reviewer, schema: implement }
      - { id: implement, prompt: implementer, alias: implementer, schema: implement }
      - { id: browser, prompt: browser-qa, alias: qa, qa: true, changeRequests: 1 }
      - { id: qa, prompt: qa, alias: qa, qa: true, changeRequests: 2 }
      - { id: review, prompt: reviewer, alias: reviewer, review: true, changeRequests: 2, followUp: { mode: de-novo } }
      - { id: resolve, prompt: steward, alias: steward }
architecture:
  planReturn: { rereads: 1 }
pm:
  attemptsPerAlias: { checkerRoutes: 1 }
```

- **`fixAt`** defaults to today's linear first step or [DAG upstream selection](../../plugins/software-factory/src/kernel/derive-task-dag.ts#L48). For a named target, require a writable ancestor of every requester it serves. Only independent prefix results stay valid. One helper sets both index and phase and supplies the DAG replay set. Use it for [changes](../../plugins/software-factory/src/kernel/derive-task-verdict.ts#L339), [early rejection](../../plugins/software-factory/src/kernel/derive-task-reject.ts#L25), [decider grants](../../plugins/software-factory/src/kernel/derive-task-decide.ts#L166), [cleanliness, red gates, merge and sync](../../plugins/software-factory/src/kernel/derive-task-gates.ts#L73) and [empty diff](../../plugins/software-factory/src/kernel/derive-task-empty-diff.ts#L64). Keep the cause-specific checks, resume point and charges. A sync fix, for example, costs no review request.
- **`rereads`** defaults to zero. With one, [reviewOnePlan](../../plugins/software-factory/src/kernel/boundary-tail.ts#L266) repeats only after an owner edit, with a fresh reader. Allow at most two owner answers on technical findings per plan per consult; never double-submit custom findings. Notes, no edit, stop or disabled returns end the loop.
- **`attemptsPerAlias`** defaults to two, first plus de novo retry. Here checker routing goes straight to the next alias after one rejected attempt. Reuse the validated [alias chain](../../plugins/software-factory/src/kernel/pm/ladder.ts#L62), mode-specific rollback and exit rules. A rejected attempt, an infra stop and an accepted result with pre-existing defects remain distinct.

**Limit:** one fix destination cannot route different reviewers to different authors. Adding an exception for every requester recreates an interpreter in flags. Use C at that point. A+ reduces code through the [shared runners](#how-the-replacements-reduce-maintained-code), not from the fields themselves.

## B. Typed recipes with named choices

A recipe is a typed function that expands a common pattern into steps and routes. The package owns the order of its slots. Projects select bindings and limits. The complete recipe view below includes inherited settings; edit only the fields that differ. Step names use A’s bindings, plus project prompts for `facts`, `riskScan` and `audit`. `run.limits` reads local config.

```yaml
launch: { recipe: recoverThenRun, midWork: resume, atBoundary: forcedStatus }
ingest: { recipe: classify, before: [branch], front: front, after: [infra], bigger: [scout] }
coordinate:
  recipe: boundedWaves
  start: { trivial: frontSession, task: byType, bigger: boundary, upscope: boundary }
  during: [steers, concerns, tester, priorityRepair, admit, serialLand]
  idle: [joinPM, stewardIfNeeded, stall, keptIfEligible, goalCheck, epicChecks]
  drain: { epic: ifParallelAndLocal, global: wholeGoal, stop: saveAndExit }
consult:
  recipe: planAndReconcile
  initial: [pack, reportsIfDue, architect, directions, reviewPlans, pm]
  later: [pack, reportsIfDue, architect, directions, codereview, reviewPlans, pm]
  reviewPlans: { readers: [plan-reviewer], returnOn: technical, rereads: 1 }
pm:
  recipe: validatedLadder
  derive: [riskScan, derive, audit]
  modes: [derive, steer, stall, concerns, checkerRoutes]
  attemptsPerAlias: { default: 2, checkerRoutes: 1 }
  retry: de-novo
check: { recipe: scopeCheck, natural: routeViaPM, forced: statusOnly, bound: run.limits.planCheckRounds }
concerns: { recipe: judgedFunnel, batch: 25, urgent: immediate, ordinary: whenCapacityFree }
tasks:
  ui:
    recipe: acceptedWork
    steps: [facts, implement, browser, qa, review]
    fixAt: implement
    requests: { browser: 1, qa: 2, review: 2 }
    signal: { decider: review, calls: 2 }
    finish: gatedMerge
  spike: { recipe: acceptedWork, steps: [facts, review], requests: { review: 0 }, finish: report }
```

`acceptedWork` expands to a prefix, a bounded author/acceptance region and a finish. `planAndReconcile` selects the reason/parity list, then expands review per eligible plan. `validatedLadder` shares attempt selection and rollback sequencing; each mode validates its own files. An explicit DAG goes through unchanged when no recipe is selected. No subclass overrides an invisible parent loop.

**Use B for repetition.** A dozen task types can share one policy and change just their reviewers. It loses to A+ on one-off flows and to C when two authors, conditional QA and a custom adjudication join need more slots. Always print expanded rows, including inherited decisions.

## C. Bounded flow tables — for branching policies

Combine [DAG dependencies and joins](https://argo-workflows.readthedocs.io/en/latest/walk-through/dag/), [unique-match decision tables](https://docs.camunda.io/docs/components/modeler/dmn/decision-table-hit-policy/#unique), and [controllers that reconcile observed state](https://kubernetes.io/docs/concepts/architecture/controller/#controller-pattern). The existing [task reduction](../../plugins/software-factory/src/kernel/derive-task-reduce.ts#L154) already does much of the last part.

**Separate policies from effects.** The package and projects use the same rows. The package selects which rows a project may override. Projects can change an author return, insert another review or shorten a retry ladder. No project can turn a forced status check into a work launch, route an unjudged concern to the architect or turn a counter into a park.

### One row type

```ts
type Budget = { owner: string; max: number; reset: 'revision' | 'planInConsult' | 'pmRun' | 'scopeConsult' };
type Destination = 'next' | { go: string } | { exit: string };
type Row = { step: string; result: string } & (
  | { to: Destination }
  | { returnTo: string; charge: string; spent: Destination }
);

export function select(row: Row, used: number, limit: number) {
  if ('to' in row) return row.to;
  return used < limit ? row : row.spent;
}
```

Index rows by `(flow, step, result)`. `next` releases successors, `go` chooses a forward branch, `exit` returns a named result to the caller. At a join, wait for all selected predecessors; a skipped branch contributes no findings. For a return, pass the prior spend and its budget limit to `select`. A returned row charges one named budget and reopens the path from its target through the requester. With no credit, take `spent` instead. The reducer counts the recorded decision once, never the number of times a caller asks for it. A step's own change-request budget is the default charge; an adjudicator can charge the author. Calls, requests and technical retries have separate counters.

Use the existing step fields for bindings, `after` for dependencies and `on` for rows. A role supplies standard rows; the loader replaces a row by exact key, rejects conflicting definitions, and expands the result for inspection. Keep validators, evidence aggregation, concurrency and counters in typed code. The table only decides what to do with classified facts.

### Whole control surface

This is the **execution map of the TypeScript scheduler**, shared by A+ through D. Keep it in code. Only the sequential decisions inside it become rows. A flow exit returns control to its caller.

```text
launch   recover → unfinished ingestion | interrupted work | boundary relaunch | final
ingest   branch → front → class steps → trivial session | standalone task | boundary
resume   repair unreadable artifacts if needed → owed boundary | waves
boundary no plan: skip check; forced: goal status; ordinary: epic checks then goal
         continued work or PM baseline exit → return to iteration with cause as applicable
         otherwise → digest/steers → refreshed gate → waves | pack and consult
consult  select by reason/parity → reports ↑ → owner → directions ↓ → review → derive
         → waves | done | blocked; process final owner decisions before starting PM
wave     poll steers, concerns, tester alongside admission; serialize landings
         quiet → join PM → refresh → stop/drain or recovery stages → refreshed holds
recovery steward → stall/concerns PM → eligible kept landing → goal check → epic checks
         work resumed → poll; urgent → drain; quiet → boundary
side     steer → first owner | PM → local edit | intent carry | hold | drain
         incident → unblock → repair or funnel; scope → local drain | goal drain | hold
stop     stop file → no new turns; limit → drain; promote → finish barrier and stop
```

The order matters. [A blocking incident](../../plugins/software-factory/src/kernel/dispatch-end.ts#L379) skips steward, kept landing and wave checks, not stall judgment. A steward turn returns to polling. Only with parallel architect flows does a still-red head or cross-epic conflict [set a goal drain here](../../plugins/software-factory/src/kernel/dispatch-end.ts#L89). A drained epic runs its own status check, eligible kept landing and owner consult. A blocked goal with a pending steer isn't final. An empty resume owing a boundary gives back the unused pass.

**One checker policy, distinct entry points.** Preserve the conditions in [dispatch](../../plugins/software-factory/src/kernel/dispatch-end.ts#L184), [epic polling](../../plugins/software-factory/src/kernel/dispatch-epic-check.ts#L65) and the boundary:

| Entry | Eligibility and order | Effect |
|---|---|---|
| Wave goal | Plan, open work, allowance left | Progress with follow-ups goes to PM. On a PM baseline exit, retain findings and set a goal drain only with parallel flows. Resume polling on continued work; otherwise proceed to epic checks. |
| Wave epic | Parallel drains enabled, open scope, plan | Status only when eligible. A referral drains the epic; exhaustion alone does not. |
| Ordinary boundary | Active epics bottom-up, then goal, even with empty queue. Skip a spent scope or last architect verdict. | Run the natural flow. Preserve earlier referrals across clean checks. On PM baseline exit retain usable edits and return the cause. |
| Forced boundary | Urgency, drained escalation or boundary relaunch with plan | Status only even at exhausted budget. No new wave from this check. |
| Consult gate | Forced reason, referral, absent plan, waiting architect steer, unreadable holds or no eligible ready work → consult. Otherwise test pending work. | With no pending work, consult unless budget spent; with pending work, skip if productive. A pending hold alone does not destroy productivity. |

### Package rows and project edits

The package owns these control choices. Each entry under `on` is a row; a name beginning `exit.` abbreviates an exit. The same `steps` list supports ordered execution or all-explicit `after`. The scheduler supplies the current scope, selected plans and trigger. No duplicate list of triage exits or implicit loop over all epics inside a single-scope check.

```yaml
boundary:
  steps: [classify, forced, natural, refresh, gate, consult]
  on:
    classify.noPlan: { go: refresh }
    classify.forced: { go: forced }
    classify.ordinary: { go: natural }
    forced.statusRecorded: { go: refresh }
    natural.work: exit.continue
    natural.workAndRemember: exit.continue
    natural.baselineExit: exit.continueWithCause
    natural.scopesComplete: { go: refresh }
    gate.skip: exit.continue
    gate.consult: next
ingest: { steps: [branch, front, infra, { id: scout, when: bigger }] }
consult:
  flows:
    first: { when: [initial], steps: [architect, planreview, pm] }
    later: { when: [concerns, iteration-done, steer, relaunch], steps: [architect, codereview, planreview, pm] }
planreview:
  steps: [readChangedPlan, combineFindings, answer]
  on:
    combineFindings.technical: next
    combineFindings.notesOnly: exit.ready
    combineFindings.none: exit.ready
    answer.edited: { returnTo: readChangedPlan, charge: rereads, spent: exit.ready }
    answer.considered: exit.ready
  budgets: { rereads: { owner: answer, max: 0, reset: planInConsult } }
pm:
  steps: [derive]
  attemptsPerAlias: { default: 2 }
ladder:
  steps: [attempt, validate, rollback]
  on:
    validate.valid: exit.commit
    validate.validAtInfraStop: exit.commitAndStop
    validate.partial: exit.commitAndDefer
    validate.baselineOnly: exit.commitWithFindings
    validate.invalid: { go: rollback }
    rollback.retryable: { returnTo: attempt, charge: retries, spent: exit.exhausted }
    rollback.escalatedQuestion: exit.asked
    rollback.outage: exit.infra
natural:
  steps: [plancheck, checkerRoutes]
  on:
    plancheck.progressWithWork: next
    plancheck.progressEmpty: exit.clean
    plancheck.architect: exit.referred
    checkerRoutes.continued: exit.work
    checkerRoutes.onlyCancelled: exit.clean
    checkerRoutes.left: exit.referred
    checkerRoutes.mixed: exit.workAndRemember
    checkerRoutes.baselineExit: exit.baselineExit
    checkerRoutes.exhausted: exit.referred
    checkerRoutes.infra: exit.infra
forced: { steps: [statusOnly], on: { statusOnly.report: exit.statusRecorded } }
signal:
  steps: [decide]
  on:
    decide.approve: exit.resumePoint
    decide.changes: exit.grantFix
    decide.reject: exit.parkWithReason
    decide.unresolvedAtLimit: exit.parkMechanical
funnel:
  steps: [taskFilterIfApplicable, concernsPM, checkerIfRequired, responsibleOwner, parentIfNeeded, humanIfBlocked]
  on:
    concernsPM.filed: exit.trackTask
    concernsPM.folded: exit.trackTask
    concernsPM.dismissed: exit.close
    concernsPM.unjudged: exit.defer
    concernsPM.unresolved: next
    checkerIfRequired.resolve: exit.close
    checkerIfRequired.task: exit.trackTask
    checkerIfRequired.reopen: exit.rejudgeOnNewEvidence
```

- **Boundary:** the ordinary entry calls `natural` once per eligible scope in order. Fold `clean` and `referred` into the running gate evidence and keep going; emit `scopesComplete` after the last one. Other results exit immediately. `infra` propagates from any operation. `refresh` re-reads holds and steers before `gate`.
- **Signal:** the locked `parkMechanical` row records the existing fallback during migration. The intent correction replaces that one exit with `pendingPM` everywhere. Projects choose decider binding and allowance, not permission to park without judgment.
- **Consult:** preserve [reason and parity precedence](../../plugins/software-factory/src/kernel/architect-flow.ts#L67), shared owner session, epic-first review, pending custom findings even without a plan edit, and the pre-PM flush. Give the imported lists stable names in declaration order; reject ambiguous new reason/parity choices. Only technical findings with returns enabled enter `answer`. Pack, reports and directions stay attached to their kernel stages.
- **PM:** `derive` invokes the same `attempt → validate → rollback` subflow as the other modes. The retry budget is the length of the expanded `aliases.*.escalateTo` attempt list minus one, per PM run. Validation emits only legal results for the mode. Exhaustion returns to the caller: derive stops with findings, steer goes to the boundary, stall leaves unresolved tasks, concerns defer the failed batch, checker routes preserve a referral. Infrastructure interrupts use the existing outage policy.
- **Checker:** ordinary rounds use `run.limits.planCheckRounds` per scope since consult. Forced checks are status only. `workAndRemember` releases work while retaining the referral. An [accepted baseline exit](../../plugins/software-factory/src/kernel/pm/routes/plan-check.ts#L438) retains valid edits and findings; the caller decides whether to resume immediately.
- **Funnel:** this is the order of eligible judgments, not six turns per item. Keep triggers and batching with the scheduler. Repeated upscope send-on, PM forward/block and subarchitect reports keep their current audience rules. To require explicit per-item referral, extend the checker schema with `refer`, validate the ID and evidence against the brief, then add `checkerIfRequired.refer: next`. A global verdict doesn't identify an individual item. Retain unresolved work below when a required judgment is missing. Only a gating referral starts a drain; advisory items wait.

**What a project writes.** Start with A's bindings (including role, prompt, path, schema, follow-up, alias and escalation). Normalize step definitions by ID within their flow before applying project edits. Strings in `steps` refer to that catalog. Objects merge; lists replace. Here the project adds an assessment on odd relaunches, a second plan-owner opportunity, one checker routing attempt per alias, two PM turns around derive and a narrower browser return. It supplies the named prompts. Ingestion, forced checks, eligibility, ownership, validation, stops and the spike flow are inherited. Reject any override of a locked row at load time.

```yaml
bindings:
  facts: { prompt: research, alias: reviewer, schema: implement }
  style: { prompt: ui-style, alias: implementer, schema: implement }
  assess: { prompt: assess, alias: architect, deliverable: previous run assessment }
  riskScan: { prompt: risk-scan, alias: pm, deliverable: risk findings }
  audit: { prompt: audit, alias: pm, deliverable: task graph findings }
consult:
  flows:
    oddRestart: { when: [relaunch], parity: odd, steps: [assess, architect, codereview, planreview, pm] }
planreview:
  budgets: { rereads: { max: 1 } }
pm:
  steps: [riskScan, derive, audit]
  attemptsPerAlias: { checkerRoutes: 1 }
flows:
  ui:
    steps: [facts, implement, style, browser, qa, review, resolve]
    fixAt: implement
    on:
      browser.changes: { returnTo: style, spent: exit.signal }
```

**Expanded UI decision sheet.** `resolve` is a conflict handler, not the next step after approval. `fixAt` covers all non-verdict rework listed in A+. Keep `facts` only while its independent research input is unchanged.

| Step | Success | Return while credit remains | Spent / other result |
|---|---|---|---|
| facts → implement → style | Release next; check edited tree before browser | Mechanical fixes → implement under the cause's own limit | Unresolved signal → decide |
| browser | Accept → qa | Changes → style, charge browser (1) | Invalid last-call changes → signal |
| qa | Accept → review | Changes → implement, charge qa (2) | Invalid last-call changes → signal |
| review | Approve → gated merge | Changes or reject → implement, charge review (2) | Reject → agent park; invalid changes → signal |
| decide | Approve → saved resume point | Changes → bounded grant to implement | Reject → agent park; two calls spent without resolution → PM judgment after the intent fix |
| merge / resolve | Green → finish | Red → implement; conflict → resolve | Follow merge recovery, never bypass checks |

Preserve the delivery validator: it refuses `changes` on a last acceptance call. The signal row handles a [record that still contains it](../../plugins/software-factory/src/kernel/derive-task-verdict.ts#L276). Last-call approval carries any material debt. Checks follow actual tree identity, including edits by QA. A reply without edits can be valid.

### Variant: two reviewers and an adjudicator

Replace UI `steps` and `on` together (remove the browser override). The `safety` and `settle` bindings below use the existing review and adjudication roles. `after` describes the join, not permission for concurrent writers on one worktree.

```yaml
bindings:
  safety: { prompt: safety-review, alias: reviewer, review: true }
  settle: { prompt: adjudicator, alias: reviewer, adjudicate: all }
flows:
  ui:
    fixAt: implement
    steps:
      - { id: facts, after: [] }
      - { id: implement, after: [facts] }
      - { id: qa, after: [implement] }
      - { id: review, after: [qa] }
      - { id: safety, after: [qa] }
      - { id: settle, after: [review, safety], when: anyFindings }
      - { id: resolve }
    budgets: { authorFix: { owner: implement, max: 1, reset: revision } }
    on:
      settle.approve: next
      settle.changes: { returnTo: implement, charge: authorFix, spent: next }
      settle.reject: { returnTo: implement, charge: authorFix, spent: exit.parkWithReason }
```

Collect both reviews. No findings skips adjudication. `settle.changes: next` expresses `iterateAuthor: false`; otherwise the author pays once and surviving findings proceed when spent. A reject on the last call parks. Keep single-review `adjudicate: last` distinct: it intercepts just the last **honored** change request, not the last-call verdict.

On a return, invalidate the target, the path through the requester and any completed consumers whose inputs changed. Recompute readiness. Never reuse a green gate on a different tree or publish a stale join. Require an ancestor target and one owner per budget. Revision resets task steps, **not** the PM's per-iteration amend cap.

### TypeScript extension point

Register small typed functions with the package, not JavaScript loaded from a project. Return a finite result rather than a command. Here is the checker example, applied to the [PM result](../../plugins/software-factory/src/kernel/pm/routes/plan-check.ts#L399) **before** [round construction](../../plugins/software-factory/src/kernel/plan-check.ts#L444) drops `left`:

```ts
export function classifyRoutes(r: PlanCheckPmResult) {
  if (r.status === 'infra' || r.status === 'exhausted') return r.status;
  if (r.status === 'architect') return 'baselineExit';
  if (r.continued.length) return r.left.length ? 'mixed' : 'continued';
  return r.left.length ? 'left' : 'onlyCancelled';
}
```

Keep the payload (work, findings and scope) beside this result. A continuation excludes cancellations. `left` feeds the consult gate. `baselineExit` immediately returns `continue` **with cause** at the boundary even with no work; a wave uses the parallel-drain rule above. Preserve both in subsequent gate decisions. A rejected rung never supplies an accepted route. The [historical reader](../../plugins/software-factory/src/kernel/boundary-checker.ts#L120) must also handle missing records and ambiguous associations; do not manufacture an empty accepted batch.

## D. XState v5 as the transition engine

Use **the same process input as C**, including the complete configuration and variant above. Replace table evaluation, not storage, with a compiler to small XState machines. Don't require projects to author both. This is the machine decomposition for that input; each line is a chart factory with typed input/output events, not a live child process:

```text
Goal(scope)      recover → ingest | resume | boundary → prepare → consult → waves | done | blocked
Wave(scope)      observe → admit → wait | join → steward → stall → kept → check | drain → boundary | stop
Consult(scope)   reports → owner → directions → PlanReview(plan)* → PM(derive) → ready
PlanReview(plan) read → collect → answer → read [rereads left and edited] | ready
PM(mode,batch)   attempt → validate → accept | rollback → retry | nextTier | modeExit
Check(scope)     forced → status → boundary; natural → report → PM(routes) → work | gate
Concern(id)      filter → PM(concerns) → checker → owner → parent → human; exit on disposition
Task(revision)   readyDAG → turn → gate | verdict → rewind | signal | readyDAG → merge | report
Signal(task)     decide → resume | fix | park | pendingPM
```

Generate the sequential nodes from `steps`, with the same `after` readiness function for dynamic DAGs. The parent receives an explicit child result. Pass IDs, counters and observed facts in context; avoid a state per count or one parallel region per task. One reusable machine factory per protocol plays the role of a common base class, without inheritance or virtual calls hiding transitions.

Here is a standalone JavaScript example for the ordinary review decision. The kernel supplies prior request count, limit and a recorded verdict; the result is a **route label**, not permission to merge. The guard selects the available or spent branch. `changes` at the limit models the invalid recorded outcome, not a valid new request.

```js
import { createMachine, transition } from 'xstate';
const review = createMachine({
  initial: 'read',
  states: {
    read: { on: {
      approve: 'advance',
      reject: [{ guard: 'room', target: 'rewind' }, { target: 'park' }],
      changes: [{ guard: 'room', target: 'rewind' }, { target: 'signal' }]
    } },
    advance: { type: 'final' }, rewind: { type: 'final' },
    park: { type: 'final' }, signal: { type: 'final' }
  }
}, { guards: { room: ({ context }) => context.used < context.max } });
export function route(used, max, verdict) {
  const state = review.resolveState({ value: 'read', context: { used, max } });
  const event = { type: verdict };
  if (!state.can(event)) throw new Error('unhandled verdict');
  return transition(review, state, event)[0].value;
}
```

**Benefits:** [pure transitions](https://stately.ai/docs/pure-transitions) compute the next snapshot and actions without running a live actor. [Graph tools](https://stately.ai/docs/graph) can produce paths for finite models; use bounded counters and representative events. Nested interruption and return paths can be inspected in isolation. **Costs:** [guards are first-match](https://stately.ai/docs/guards), [unhandled events can do nothing and targeting a parent can reset its children](https://stately.ai/docs/transitions). Validate coverage, use disjoint guards or explicit precedence, and never infer progress from event delivery. [Restoring actors](https://stately.ai/docs/persistence) can restart invocations without rerunning actions. Keep timers, spawning, git and retries outside the machine. For this review decision alone the adapter costs more than the two-column table.

## Edge cases: where the complexity goes

A distributes these decisions across the call sites above. A+ shares the common decisions in code, B uses recipes, C explicit routes, D local charts. All need the code in the last column.

| Failure or boundary | Required decision | Code that must remain |
|---|---|---|
| No usage/output, outage, malformed output, true failure, sync conflict | Glitch/fallback doesn't consume a reminder or change request; missing delivery gets bounded repair; sync fallout gets an extra same-dev turn, then restores the interrupted signal. | Turn classification, process cleanup, commit even on failure, retry deadlines, portable session/alias selection. |
| Two reviewers, empty reply-only fix, rejected last call, red after a decider approval | Skip an empty adjudication join, charge exactly one owner, don't treat a reply as an empty failure. Reject earlier → fix; final negative agent verdict → keep branch and park. Decider approvals consume calls too. | Revision-scoped counts, grant accounting, typed resume point (retry step, checks, merge or past-step), agreement tied to the right finding. |
| Park → amend → park, or repeated upscope | One PM decision per park; same slug only for permitted amend, else cancel/replace/split/leave. Merge valid in-scope work; keep otherwise useful base; don't refile the remainder on retry. Standalone upscope enters planning. | Lineage and task ownership, `base` validation, kept-branch eligibility, deduplication, no reset by renaming. |
| PM writes partly good results during dispatch | Keep validated partial judgments, defer only missing IDs. Reject introduced defects and roll back rejected marks. Never fold into a running task. Don't retry an unchanged failed batch on every poll. | Live running set, serialized PM writes, snapshot restore, compare against baseline, settle before wave exit. |
| Old concern, new evidence, new audience, second upscope | Address only shown evidence for that audience; keep owner/debt/gate rules separate. Release the right hold; a forwarded child can't dispose its root. | Identity and evidence epochs, provenance, task citations, audience-specific `shownConcerns`, tester green → later red reopens. |
| Urgent steer during review, stop file during drain | Before first plan route to first owner or hold for PM; later local steer to PM, intent edit to intent agent, boundary-only waits. Drain affected work on urgency. STOP forbids another agent launch, even a repair. | Mailbox claim/answer idempotence, watches, stop gate at launch, goal vs epic drains, no self-hold on the answering spike. |
| Gating CI vs flaky/slow/pre-existing red | High-priority repair; gating blocks ordinary dev, not spikes or the repair. Advisory never forces consult or blocks merge. Failed repair enters the funnel, not a direct architect call. | Gate evidence, incident dedup, repair ownership, test quarantine and coverage restoration, independent tester holds. |
| Concurrent epics and a cross-epic conflict | Local drain only when enabled and attributable. Goal red/cross-epic/top need dominates. Bottom-up reports/checks, top-down directions, one shared merge lane. | DAG admission, named semaphores, scope locks, per-epic consult cap separate from top passes, plan write isolation. |
| Stopped mid-turn, interrupted ingestion, partially moved refs | Resume work, not planning by default. Adopt ingestion only with its promised product. A task outcome file alone isn't a commit. Reconcile every repo before retrying a landing. | [Orphan recovery](../../plugins/software-factory/src/kernel/recovery.ts#L139), [ref moves and rollback](../../plugins/software-factory/src/kernel/integrate/merge-task.ts#L31), immutable records and physical tree checks. |

### Migration tests

1. **Checker and PM.** Epic E has one of two rounds left. Checker proposes A and B. Rejected rung says leave A. Accepted rung continues A and leaves B. Restart after the accepted record: one epic round charged, A runnable, B retained across a clean round, no goal charge. Restart before acceptance: ignore rejected routes. The latest `progress` [does not itself summon the architect](../../plugins/software-factory/src/kernel/resume.ts#L34); the [missing route record](../../plugins/software-factory/src/kernel/boundary-checker.ts#L125) counts as a referral for the gate. No automatic restart of that PM ladder. A recovery seal spends no round and reports no verdict. An urgent drain gets status only. Repeat with baseline findings, both with and without continued work, to catch a premature consult.
2. **Escalation cycle.** Two tasks raise the same gate failure. PM closes one unrelated concern, folds a second, omits the gate. Only the gate remains for judgment; omission isn't a referral. Suppress immediate redispatch of the unchanged failed batch. Keep the eligible repair runnable. A real referral drains the appropriate scope, not another PM retry. The architect seeing the gate doesn't close it. Green then red creates a fresh actionable episode. See [hold semantics](../../plugins/software-factory/src/kernel/dispatch-holds.ts#L21) and [architect disposition](../../plugins/software-factory/src/kernel/concern-architect-turn.ts#L67).
3. **Replay region.** Browser requests a style change. Only style and affected consumers repeat; no research or implementation turn. Then QA reports a defect. Re-enter implementation, rerun style and required checks, preserving browser spend. Repeat with a red gate, a sync conflict and a decider grant: same author target, three distinct accounts. Edit a plan on its first answer: one fresh read, no duplicate custom finding, no third answer.

### How the replacements reduce maintained code

Four retry regions including exit handling occupy 190 lines: [derive](../../plugins/software-factory/src/kernel/pm/ladder.ts#L198) 198–241, [steers](../../plugins/software-factory/src/kernel/pm/routes/steer.ts#L109) 109–133, [stalls](../../plugins/software-factory/src/kernel/pm/routes/stall.ts#L153) 153–223 and [checker routes](../../plugins/software-factory/src/kernel/pm/routes/plan-check.ts#L312) 312–361. Replace the four loops with this runner. Bind each mode to its existing validator, accepted-write handler and rollback at setup. Expand the configured attempts once over the acyclic alias chain. Keep the original rollback snapshot; read current tasks for each turn.

```ts
async function runLadder<R>(p: PreparedMode<R>, attempts: readonly Attempt[]): Promise<R> {
  let failure: string[] = [];
  for (const attempt of attempts) {
    if (p.stopping()) return p.stop();
    const turn = await p.run(attempt, failure);
    const result = await p.validate(turn, attempt);
    if (result.kind === 'accept') return p.commit(result, turn);
    if (result.kind === 'acceptThenStop') return p.commitAndStop(result, turn);
    const rejected = await p.rollback(result, turn, attempt);
    if (rejected.kind === 'exit') return rejected.value;
    failure = rejected.reasons;
  }
  return p.exhausted(failure);
}
```

The mode adapter carries context across attempts: a steering claim can grow; a stall can defer a subset; a rejected stall must roll back its marks; baseline findings survive a valid derive. [Steer routes validated just before an infra stop](../../plugins/software-factory/src/kernel/pm/routes/steer.ts#L194) must commit before stopping; intent carry waits. Thus `acceptThenStop` precedes generic outage handling. Keep retryable rejection distinct from a rollback that must exit.

**Size budget:** after the 14-line runner, at most 175 net new lines remain for all adapter changes, type definitions, config and test deltas in this slice. Count moved logic against that budget; reuse existing validators rather than moving 190 lines into four callbacks. Keep a shared turn builder for the task read, repair note, target selection, snapshot and baseline comparison. Four independent builders would spend the budget before adding any policies.

| Decision | Remove | Keep once |
|---|---|---|
| Checker | Separate interpretations of accepted routes in `checkerRoundRouted` and `planCheckRouted`, duplicated allowance tests | One classification, plus the entry table above. Preserve legacy record selection in the reader. |
| Task | Duplicate rewind resets, repeated verdict-to-debt decisions and a second reduction solely to discover whether a rejection parked | Return the resulting disposition with the transition. Keep DAG readiness and tree checks. |
| Consult | Per-flow list traversal, session selection and retry flags | Shared step runner with owner/session adapters. Keep saga ordering and plan validation. |

B specializes the shared runners with typed recipes. C replaces variable branches with indexed outcome rows. D uses generated transitions **instead of** the C lookup, never beside it. Count the chart adapter and retained guards. For the flat review example, C needs two destinations per verdict; D still needs that data and adds event translation. Use C there.

**Engineering estimates for choosing the first cut.** Count maintained lines, including schemas, adapters and test changes. Remove a region only when its callers have switched. Deletion ranges below are targets, not the size of the surrounding files.

| Increment | Remove | Add | What consumes the budget |
|---|---:|---:|---|
| All replacements: PM loop consolidation | 190 | 130–170 | Runner, four bindings, common turn builder, mode limits, changed tests |
| All: checker routing | 60–80 | 45–65 | Classifier, existing record selection, caller-specific exits and tests |
| A+: author and plan returns | 40–65 | 55–90 | Shared resets, target validation, DAG selection, reread bound and cases |
| B instead of further flags | 100–150 | 80–140 | Factor repeated list walks into typed slots and one expansion path |
| C instead of branch-specific walkers | 220–320 | 180–290 | Replace variable routing in task and consult reducers with row schema, expansion, validation, data and cases |
| D instead of C lookup | 10–25 | 40–90 | Chart generation, context conversion and event coverage for the same decisions |

B and C compete for some of the same deletions. Do not add their savings together. A+ alone can grow the task reducer; land it with the common cuts only if the combined diff shrinks. D loses on flat routes. It needs a separate win from removing handwritten nested state, not just drawing it.

### What stays outside the routing change

- **Records and reload.** Keep [current-config reduction](../../plugins/software-factory/src/kernel/dispatch-end.ts#L113) and [per-turn reload](../../intent/observability-dashboard.md). Rebuild the table on config change. Preserve IDs and paths; rederive from tasks and records. Validate that active steps and results still resolve. No per-record policy store, migration service or second execution history.
- **Effects.** Retain admission, STOP checks, PM snapshots, accepted script records, rollback and merge recovery. No new command bus or staging transaction. Today's historical checker lookup uses iteration, sequence and slugs. If two checks can claim the same PM record, carry the source checker ID on the accepted record as a separate correction; preserve the old reader for old histories. Do not require this migration for row lookup.
- **Bounds.** Remove returns and the forward graph must be acyclic. Every return spends a finite counter outside the replay region. Reject mutually resetting counters. A scheduler pass must do work, consume an allowance, wait on an explicit change or exit. A fresh timestamp isn't progress. A counted top consult resets goal and epic checker windows; a subconsult resets only its epic ([current rule](../../plugins/software-factory/src/kernel/plan-check.ts#L112)).
- **Preflight and review.** Extend YAML, Zod, [role schemas](../../plugins/software-factory/src/kernel/outcome-schemas.ts#L112) and the DAG validator. Check IDs, aliases, paths, writers, joins, permitted exits, budget owners and exactly one row per finite result. Print the resolved rows and source keys from those same objects. For an actual decision show e.g. `E/check #81 → accepted routes #86 → mixed → run A; retain B; checker 2/2; reset E or top consult`. Keep private records out of agent context.

## Practical choice and rollout

| Option | Change cost | Config-only reach | What makes review hard | Choose if… |
|---|---|---|---|---|
| A current | None initially | Existing lists, bounds and flags | A decision spans several call sites | Mostly prompt/tier changes; accept the routing gap |
| A+ targeted fields | Low; reuse existing schemas and reducers | One author target, plan rereads, attempts by mode | A new field for every special case | First cut; one author per flow |
| B recipes | Low–medium | New agents and order in slots, named retry policies | Hidden defaults and combinations of flags | A few repeated patterns cover the real projects |
| C bounded tables | Medium; row expansion and validation dominate | New forward DAGs, joins, explicit guarded returns, bounded ladders and approved boundary choices | A growing predicate language or duplicated rules | Projects genuinely need distinct paths and reviewable diffs |
| D XState | Medium–high; C's input validation plus chart adapter | Same as C by design | Generated chart vs authored graph; implicit machine semantics | Hierarchy, interruption and model-based tests repay the cost |

**Other candidates.** [Temporal's TypeScript SDK](https://docs.temporal.io/develop/typescript) offers durable workflows and activities, but brings a service, workers and another execution history. A git effect still needs reconciliation. Revisit if distributed workers become the product; not a drop-in for the [self-contained Bun plugin](../../CONTRIBUTING.md#release). Argo-style DAGs alone don't model evidence-scoped returns. BPMN plus DMN is attractive when people edit graphical processes, but a second modeler, mapping layer and deployment format don't simplify this repo's review diff. A rule engine without explicit control flow makes priority and termination harder to see.

**Rollout**

1. Put real histories through the same reducer before and after extraction. Compare the next action, scope, charges, retained evidence and exit cause at each prefix, including interruptions. Start with the PM loops and checker classification. Do not run effects twice.
2. Add A+ on those shared paths. Exercise both the shipped flow and project overrides. Add C for the two-author and joined-review cases; compile the A+ short forms to the same rows. Delete the old decision paths. Use B only to shorten repeated configurations. Trial D against the same histories only for a nested protocol.
3. **Reject a rewrite that adds maintained code, adds agent calls to default traces or needs a scheduler change to add a legal return.** Count schemas, helpers, project YAML, tests and library adapters. A reviewer should be able to identify the destination, charge and spent behavior in one row and its named classifier.
4. Ship `pendingPM` and per-item referral as explicit intent corrections, separately from the routing cutover. Exercise interruption and relaunch, all three artifact backends, multi-repo rollback, packed Bun execution and saga paths before promotion. Compare observable actions with synthetic outcomes, not prompt wording.
