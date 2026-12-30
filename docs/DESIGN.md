# Design

## Mechanics

- [[ctxOnly:LoopCausesRationale]] Over-prescription and mechanical checks on agent output (e.g. which files changed) create loops and no value. A turn is judged by what the agent delivers, the gates and the review; a check on agent output stays only on evidence that it prevents real defects. What we do not want, e.g.: an early build required the architect to name every file and LOC change per task, and parked a task deterministically when its diff did not match.

## Orchestration

**Decision: one flow engine (option B), one merge and one way to run gates.** These are design defaults, not implemented behavior. The [comparison and prototypes](orchestration-options-explorations-not-decided-donotuse/README.md) show what can be shared, not what may be dropped. Each change removes the path it replaces.

### Transitions

Serves `[[TaskFlowIsConfig]]`, `[[ConfigurableFlowsAndOptions]]`, `[[KernelSchemas]]`, `[[TaskFlowEndings]]`, `[[IdempotentCrashResume]]`.

- [[OutputDecides]] One object per output kind checks the delivery and translates it to pass, changes or end, with the facts the decision needs. Only this object interprets the raw output for routing. It uses the kernel schema for structured output; architecture writes markdown, not an outcome file. The runner owns reminders. Keep edits through repair and expose only accepted work to dispatch. A missing answer is not a decision.
- [[OneFlowEngine]] One pure reducer advances an ordered list of steps from records, without knowing step or flow names. Config selects outputs, git access, change targets and bounds, optional steps, alternates and independent targets for conflicts, red gates and stuck flows. A repair resumes the interrupted work; it is not a change request. Write access alone does not mean a task lands. The scheduler owns the task DAG, admission, start conditions and drains. A PM can handle a steer while tasks run; an architect consult waits for the boundary.
- [[EngineMovesLegByLeg]] Move task, then plan, then architecture. Compare the next action and its effects on recorded histories, including restart, not just the step name. Use stable step identities and the applicable flow and plan revision so a config edit cannot silently reinterpret earlier turns. Preserve launch accounting and pending decisions: for example, an implementer's blocked or do-not-integrate proposal skips QA and waits for the reviewer, if present. Verify plan checker rounds, forced consults and epic order before retiring the corresponding loops.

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
