# Design

## Mechanics

- [[ctxOnly:LoopCausesRationale]] Over-prescription and mechanical checks on agent output (e.g. which files changed) create loops and no value. A turn is judged by what the agent delivers, the gates and the review; a check on agent output stays only on evidence that it prevents real defects. What we do not want, e.g.: an early build required the architect to name every file and LOC change per task, and parked a task deterministically when its diff did not match.

## Orchestration

**Decision: one flow engine (option B), one merge and one way to run gates.** These are design defaults, not implemented behavior. The [comparison and prototypes](orchestration-options-explorations-not-decided-donotuse/README.md) show what can be shared, not what may be dropped. Each change removes the path it replaces.

### Transitions

Serves `[[TaskFlowIsConfig]]`, `[[ConfigurableFlowsAndOptions]]`, `[[KernelSchemas]]`, `[[TaskFlowEndings]]`, `[[IdempotentCrashResume]]`.

- [[OutputDecides]] One object per output kind checks the delivery and translates it to pass, changes or end, with the facts the decision needs. Only this object interprets the raw output for routing. It uses the kernel schema for structured output; architecture writes markdown, not an outcome file. The runner owns reminders. Keep edits through repair and expose only accepted work to dispatch. A missing answer is not a decision.
- [[OneFlowEngine]] One pure reducer advances an ordered list of steps from records, without knowing step or flow names. Config selects outputs, git access, change targets and bounds, optional steps, alternates and independent targets for conflicts, red gates and stuck flows. A repair resumes the interrupted work; it is not a change request. Write access alone does not mean a task lands. The scheduler owns the task DAG, admission, start conditions and drains. A PM can handle a steer while tasks run; an architect consult waits for the boundary.
- [[EngineMovesLegByLeg]] Move task, then plan, then architecture. Compare the next action and its effects on recorded histories, including restart, not just the step name. Use stable step identities and the applicable flow and plan revision so a config edit cannot silently reinterpret earlier turns. Preserve launch accounting and pending decisions: for example, an implementer's blocked or do-not-integrate proposal skips QA and waits for the reviewer, if present. Verify tech lead rounds, forced consults and epic order before retiring the corresponding loops.

### Execution review

Serves `[[ExecutionReview]]`, `[[TechLead]]`, `[[FollowUpReview]]`, `[[TaskInContext]]`.

- [[OneScore]] One number decides when the tech lead looks: the weights of the events since his last look, derived from records and task files, so a restart gives the same answer. Process config holds them:
  ```yaml
  executionReview:
    at: 20         # the score that calls him
    ended: 1       # a task flow merged or finished
    parked: 4      # a task flow failed or was parked
    raised: 2      # an upscope, or a concern passed to him
    milestone: 5   # the last task of a milestone ended
    derived: 0     # the PM derived tasks from a new plan; set it to `at` for a look before they start
  ```
  Without the score he is called at once for a concern or follow-up that holds other work up, and when nothing but follow-ups he has to approve could start. A review cut off by a crash or a stop is no look: he is called again. A concern that is all that is left needs no review: the wave ends, and his plan check decides it.
- [[TaskFileIsTheDecision]] What the tech lead decides about a task stands in the task file: cut, type, tier, `deps`, `order`, `onHold`. So does the architect's `deferred`, which the PM carries over from the plan. Readiness is computed once from files and records, so dispatch, boundary, status and dashboard agree. A milestone counts a deferred task like a cancelled one; nothing may wait for a deferred task. His outcome carries the reasons, the cancellations, the decisions on concerns and the call for the architect.
- [[DeliveredThenApplied]] The review turn is read-only on the live files. Changed and new task files are part of what it delivers: the kernel validates them against the current graph, seals them with the record and then applies them. A crash before acceptance leaves nothing behind; a crash after it is finished from the record. The review takes its turn with the PM's, one author at a time.
- [[ExpandedOnCreation]] A task names its sources: plan headings, optionally with line ranges (`design`), and concern ids (`concerns`). The kernel copies their text into the task file when the task is created, and again only when these references or the task's revision change. So a later edit of the plan neither breaks nor silently changes a task; when the architect changes the passage, the PM amends the task. The tech lead or the PM adds a sentence or two only where the sources do not say why.
- [[FitPerTurn]] What the task graph knows is not stored: the kernel writes it into the launch folder for each turn of implementer, QA and reviewer: the milestone, what the task builds on, who waits for it, what runs beside it.
- [[CallUntilAnswered]] The call for the architect is derived from the review's record until an architect turn has ended after it, so a crash, a stop or a launch bound cannot lose it. It needs no drain: tasks on hold do not start, and when nothing else can start the boundary opens. `architecture.flows` maps the launch reason `consult` to the steps of a brief consult; a config without such a flow runs the full one.

Not implemented yet:

- [[OneTechLeadTurn]] The plan check still reports follow-ups and the PM writes them. It should deliver tasks the way the execution review does; the PM's plan-check route then goes.
- [[RemarkablesCondensed]] The iteration summary lists every remarkable as written. The PM should condense them to a few lines; the full list stays in the history.
- [[DeferredInClosingReport]] A deferred task is named in the iteration summaries. The closing report should name it too, once there is one (see `[[ClosingReport]]`).
- [[OverrideOnDashboard]] The owner overrides a decision on a concern with a steer. The dashboard shows the decisions but cannot change them yet.
- [[BriefConsultInSaga]] In a saga every call opens the full flow. A brief one would have to go to the architect who owns the epic (see `[[SagaEscalationChain]]`).

### Merge

Serves `[[PreTurnBranchSync]]`, `[[GoalBranchAndSteward]]`, `[[StewardMergeLadder]]`, `[[MultiRepoProjects]]`.

- [[OneMerge]] Merge the captured goal head into the task branch before each turn, check and landing. Resolve conflicts there. For an approved integration, judge the resulting tree immediately and publish that exact tree as one squash commit with the captured goal head as its only parent. Compare-and-swap against that head; if it moved, sync and judge again. No second merge, merge scratch worktree, slot or comparison with a second merge result.
- [[LandAllReposOrNone]] Judge the combined tree, then serialize publication, not gate runs. Recheck all captured heads, including unchanged siblings. Journal old and new refs before moving any; only changed repos get commits. On failure undo moves by compare-and-swap. On resume reconcile the journal with actual refs before retrying. Never overwrite an outside commit or report a partial landing as success; retain unresolved moves for recovery.

### Gate runs

Serves `[[TreeKeyedGateCache]]`, `[[CiCdFailureAdjudication]]`, `[[FlakyGateFailure]]`, `[[InfraRetry]]`, `[[AsyncGates]]`.

- [[JudgeTree]] One runner for base, cut, task, integration, goal and tester gates. Share completed evidence and logs for the same tree (all repos) and gate definition. A pending run is followed, not restarted; an infra fault is not a verdict. Keep task decisions separate: QA, or the last agent without QA, judges each remaining or disputed failure. An approval alone cannot clear a red gate. A red goal starts the configured CI/CD pipeline immediately, not a second steward pass.
- [[BaseRedIsALookup]] Record which tree the task started from. Look up failures on that tree, not today's goal head, by test when identified and otherwise by gate. The optional cut check populates the same store; run missing checks when needed. Share evidence, not a blanket exemption for a gate. Keep links to existing concerns and repair tasks instead of filing them twice.

## Dashboard

Serves [dashboard.md](intent/dashboard.md) (`[[MinimizeFirstHandCode]]`, `[[PMDashboard]]`, `[[Navigation]]`).

- [[DashboardUIFramework]] The dashboard is built on an established, full UI framework (or a few) that supplies the design system, theming (light and dark), page layout and ready widgets: tables with filtering, forms, statistic cards, tabs, trees, timelines, dialogs. Bare React with headless primitives and hand-written CSS is too low a level. Pages compose the framework's components; first-hand code is data mapping and composition, and first-hand styling is theme settings and minimal layout. Existing pages move to the framework, which replaces what it covers. The architect picks one, such as:
  - Ant Design with Pro Components (app layout, filterable tables, schema-driven forms) and Ant Design Charts
  - Mantine with its charts and dates packages and Mantine DataTable
  - MUI Material with the community editions of MUI X

  Specialized libraries only fill the framework's gaps, themed to match it, such as: task boards with dnd-kit or Pragmatic drag and drop; movable dashboard tiles with gridstack.js; dependency graphs with React Flow and dagre; milestone timelines with SVAR React Gantt (open-source edition); plan diagrams with Mermaid; transcripts and diffs with react-markdown, Shiki and diff2html.
