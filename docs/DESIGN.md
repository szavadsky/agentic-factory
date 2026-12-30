# Design

## Mechanics

- [[ctxOnly:LoopCausesRationale]] Over-prescription and mechanical checks on agent output (e.g. which files changed) create loops and no value. A turn is judged by what the agent delivers, the gates and the review; a check on agent output stays only on evidence that it prevents real defects. What we do not want, e.g.: an early build required the architect to name every file and LOC change per task, and parked a task deterministically when its diff did not match.

## Orchestration

Starting point, not built: the [proposal](orchestration-options-explorations-not-decided-donotuse/README.md) with its PoCs [step-contract](orchestration-options-explorations-not-decided-donotuse/poc/step-contract/) (transitions) and [one-merge](orchestration-options-explorations-not-decided-donotuse/poc/one-merge/) (merge). Each change deletes the code it replaces; no second path stays behind a flag.

### Transitions

Serves `[[TaskFlowIsConfig]]`, `[[ConfigurableFlowsAndOptions]]`, `[[KernelSchemas]]`, `[[AgenticParkAndKeptBranches]]`.

- [[OutputDecides]] One object per kind of output holds its schema, its check and `decide`, which returns pass, changes or end. A config step picks it by name; a new kind is a kernel change. The turn runner asks again while the check fails, the same for every agent. No other code reads an outcome to choose the next step.
- [[OneFlowEngine]] Architecture, plan and task flows are step lists in one config, folded from the records by one reducer that knows no step or flow by name. A step says what the reducer needs: git access, who repairs red gates, who gets a change request and how often, whether it may be skipped, the alternate aliases. Config names the steps for a conflict and for a stuck flow. Legs connect by start conditions, not one nested flow: a steer or a concern needs the PM while tasks run.
- [[EngineMovesLegByLeg]] Task leg first, compared position by position with today's reducer, then plan, then architecture. The PoC does not cover, so design with the leg that needs it: start conditions, epics, launch counts, plan revisions, and the confirmation of blocked and "do not integrate" (TaskFlowEndings; default: the reviewer step is marked as the one that confirms).

### Merge

Serves `[[PreTurnBranchSync]]`, `[[GoalBranchAndSteward]]`, `[[StewardMergeLadder]]`.

- [[OneMerge]] The goal head is merged into the task branch before every turn, check and landing, by one function; a conflict stays in that worktree for the step config names. Landing is one commit of the judged tree on the goal head and a ref move that fails if the goal branch moved, then merge and judge again. No second merge, scratch worktree, merge slot or preservation check.
- [[LandAllReposOrNone]] With sibling repos the refs move in order, and a move that fails puts the moved ones back. A crash between two moves is finished or undone on resume from the merge record written before the first move.

### Gate runs

Serves `[[TreeKeyedGateCache]]`, `[[FlakyGateFailure]]`, `[[InfraRetry]]`.

- [[JudgeTree]] One function judges any tree (base, task, merged, goal head): run, mark host faults, free disk space and retry, rerun the reds, ask the infra agent, write one record.
- [[BaseRedIsALookup]] Results are stored by tree, so "was this gate red before the task" is a lookup of the base tree's result, run when there is none; no separate baseline ledger or cut-gate records.

## Dashboard

Serves [dashboard.md](intent/dashboard.md) (`[[MinimizeFirstHandCode]]`, `[[PMDashboard]]`, `[[Navigation]]`).

- [[DashboardUIFramework]] The dashboard is built on an established, full UI framework (or a few) that supplies the design system, theming (light and dark), page layout and ready widgets: tables with filtering, forms, statistic cards, tabs, trees, timelines, dialogs. Bare React with headless primitives and hand-written CSS is too low a level. Pages compose the framework's components; first-hand code is data mapping and composition, and first-hand styling is theme settings and minimal layout. Existing pages move to the framework, which replaces what it covers. The architect picks one, such as:
  - Ant Design with Pro Components (app layout, filterable tables, schema-driven forms) and Ant Design Charts
  - Mantine with its charts and dates packages and Mantine DataTable
  - MUI Material with the community editions of MUI X

  Specialized libraries only fill the framework's gaps, themed to match it, such as: task boards with dnd-kit or Pragmatic drag and drop; movable dashboard tiles with gridstack.js; dependency graphs with React Flow and dagre; milestone timelines with SVAR React Gantt (open-source edition); plan diagrams with Mermaid; transcripts and diffs with react-markdown, Shiki and diff2html.
