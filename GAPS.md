# Gaps — high-level review

What differs from [INTENT.md](INTENT.md) in the factory's prompts, flows, docs, schemas and interfaces.

- **Basis**: `f1c3538d` + the 2026-11-28 INTENT edits (architect flow ownership, hybrid plan, delivery status). Kernel internals were not read; the implementation-level entries of the previous GAPS.md (deleted in `f1c3538d`) are not re-checked here.
- **Paths**: relative to `plugins/software-factory/` unless they start with `plugins/`, `docs/` or `.factory/`.
- Delete an entry in the change that closes it.

## 0. INTENT changes the factory has not seen

Goal `full` reads `INTENT.md` from `factory/full`, where INTENT last changed in `26bb11b9` (2026-11-25). Listed: changes in meaning since then. Left out: grammar, slug spelling, reformatting, and the resume/relaunch rewording in [[IdempotentCrashResume]].

**Committed on `main`, missing on `factory/full`**

- [[FeatureCICDConcern]] — new: dev raises a structured CI/CD concern; dispatched first through a config-named dev pipeline; blocks dev tasks while open. Reached the goal as steer `9d849189`.
- [[PreTurnBranchSync]] — new: merge the feature branch into the task branch before every check or turn; sync fallout is an extra dev turn outside the bounds. Reached the goal as steer `9d849189`.
- [[KernelCliCommands]] — config reloads before each turn when it has changed (was: re-read on each launch). No steer recorded.

**Committed in `bc429ba7` (2026-11-28)**

- [[ConfigurableArchitectFlow]] — redefined as a multi-agent technical-oversight flow that reports top-level remarkables and traceable proof of the intent to the operator.
- [[ArchitectRole]] — new, split out of the above: at least one frontier agent; the role may be split by config and by saga; produces the plan plus the delivery status; the reviewer duty points to the project-type responsibilities.
- [[AdvisoryPlanReview]] — reviews the architect's output, not only the plan.
- [[SagaDepthAndLiveProof]] — "one architect level is the norm" dropped; two stays the maximum.
- [[SagaEscalationChain]] — "one script owns everything down to task level through a capability-aware harness abstraction" removed; the definition moved into [[OmpRpcAndAddressableSubarchitects]].
- New section "Architect flow ownership", all new slugs:
  - [[NotwithstandingModelCostOptimization]] — judgement on the responsibilities below stays with architect grade; task-tier deciders act within the architect's direction.
  - [[ArchitecturalResponsibilitiesPrompt]] — each responsibility is traced to prompts and output shapes.
  - [[ArchDesign]] — decides the delivery's shape; documents tradeoffs in the plan and highlights them to the operator.
  - [[ArchPlanDeliveryAndMaintenance]] — two-part plan: design (flow, edge cases, decomposition, milestones, scope, blast radius) plus work bullets; no exact task definitions.
  - [[ArchTraceableDelivery]] — delivery-status file: one line per non-`ctxOnly` slug (satisfied / planned / TBD); deterministic coverage and staleness check; per-epic files in a saga; converted when done.
  - [[ArchScopeFocus]] — on a large scope, MUST split into a saga or mark slugs TBD.
  - [[UncertaintyHandling]] — slugs whose tradeoffs hinge on an open question stay TBD for architect adjudication.
  - [[ArchClean]], [[ArchCompact]], [[ArchTest]], [[ArchStack]], [[ArchFastCICD]] — software-project responsibilities, as a config-selected prompt fragment.
- [[PlanCompletenessChecker]] — judges plan items against the repo; intent coverage is not its concern (nor the PM's).
- [[KernelSchemas]] — one outcome schema per role, built as a hierarchy over a shared base (was: one outcome schema, QA its own); the delivery status has a line grammar the kernel checks.
- [[PlanToTaskReconciliation]] — design text reaches tasks mechanically: PM selectors, kernel extraction, PM validation; the PM's own notes are exceptions, never paraphrase.
- [[StatusAndDashboard]] — intent status per slug from the delivery status; the architect's report (summary, tradeoffs, decisions, concerns) is shown in the iteration summary and the dashboard.
- [[Traceability]] — the per-slug "status footnote to the plan" is replaced by the delivery status.
- [[SelfBuildArchitectFlowRotation]] — the adversarial reviewers check the codebase as well as the status; plural agents.
- [[RootReadme]] — principles live only in INTENT; no second principles document.
- `ctxOnly` only: [[ctxOnly:OverallFlowDiagram]] redrawn (side inputs, architect-flow detail); [[ctxOnly:Glossary]] adds resume / relaunch and delivery status.

**Working-tree edits after `bc429ba7` (committed in `b03e1aac`)**

- [[CICDBlocking]] — new: CICD failing, impractically slow or flaky on the feature branch is top priority; quick disablement of tests, an architecture flow turn, and a high-priority repair task to restore coverage.
- New section "Parallel execution":
  - [[MaximumParallel]] — only semaphores and the DAG limit parallelism; more tasks in flight than the maximum number of agentic turns
  - [[ParallelPriorityKernel]] — CICD gate repairs first, then finishing started task flows with deeper tasks first, then DAG
  - [[DAGAgentic]] — architects and PM rank CICD repair, clean code and technical debt, uncertainties, risks, early integration, E2E flows first
- [[CompactNess]] — new: compact and store session context when another turn of the same harness/agent can follow.
- [[MechanicalCommitsAndHashContext]] — changed: mechanical commit after each task-flow agent (was: between agents), subject to cleanliness checks before the commit.
- [[WorkOnTip]] — new: the kernel merges the feature branch into task branches at least between agentic turns; the same dev repairs conflicts with the compacted context and no alternate.

**Committed in `17d62b90` (2026-11-29), after `b03e1aac`**

- [[CICDBlocking]] — changed: quick unblock turn to confirm and disable problematic tests, automatically launched dev repair task (at most one at a time), architecture flow turn if still unresolved.
- [[AutoSemaphore]] — new: each subscription automatically has an associated semaphore.
- [[AnalysisTaskFlow]] — new: `nogit` flow for focused analysis tasks smaller than the goal scope; output is a report or git-tree changes.
- [[ctxOnly:AllFlowsAreConfigurable]] — new: the flows above are the default config, not fixed; other situations may need extra flows.
- [[ArchitectPMPromptTemplatedByFlow]] — new: flow-specific task options are templated by config, not hardcoded in PM/architect/architect-review prompts.

**Working-tree edits after `17d62b90`**

- [[IterationAndCheckerLoops]] — new rule: every consult happens at a boundary. A mid-iteration architect involvement (unresolvable merge, CI/CD design, infra escalation, urgent steer, stall) drains first; a steer that only needs an architecture decision is held until the next boundary.
- [[SteerTriageAndUrgentDrain]] — an architecture-decision steer waits for the next boundary unless urgent.
- [[PlanCompletenessChecker]] — sends follow-up tasks back only at a natural iteration end; before a forced consult (urgent steer, drained escalation, relaunch) it runs once and its status goes to the architect.
- `ctxOnly` only: [[ctxOnly:OverallFlowDiagram]] redrawn (resume vs relaunch, CI/CD and infra side inputs, merge ladder, boundary and forced-consult drain); a default task-flow diagram added.

**Working-tree edits after `de285d3f`**

- [[ParallelArchitectFlows]] — new factory config option `allowParallelArchitectFlows` (default off). On, in a saga: an epic-attributed escalation or steer drains only that epic and consults its subarchitect while other epics keep dispatching; a red goal branch, cross-epic conflicts and top-architect matters stay goal-wide; each epic consult counts toward the architect-iteration bound. [[IterationAndCheckerLoops]] and the overall flow diagram reference it.

**Working-tree edits after `4742e588`**

- [[ctxOnly:ModelTierTaxonomy]] — frontier grade now also covers tradeoff analysis, complex review and complex debugging that task-tier agents cannot settle; escalation to the implementer tier stays the first step for a task that goes wrong. Context for the pitch's positioning; no slug changes.

**Working-tree edits after `ab63a8fe`**

- [[TaskEscalationAlias]] — escalation has two routes: the architect's advance flag for a complex task (complex is not large; a large scope is divided, not escalated) and a deterministic kernel escalation when a task goes wrong. The architect may also call it on review.
- [[ReviewAdjudicationAgent]] — records the data point that more than half of review findings are not useful (Anthropic ship review process and other review studies) and names the two config-selected modes: review findings as concerns (default) or a separate adjudicator validating findings before the author sees them.

**Working-tree edits after `01bc841e`**

- [[KernelSchemas]] — step outcomes now follow the naming pattern `outcome/<step>.yaml` (`<step>` from the factory config: `implement`, `review`, `review-2`, `review-adjudication`); a flow with one step per role may keep `outcome.yaml`. The kernel validates the named step's role schema; a missing or invalid file is a failed turn, never an empty result. The built kernel still reads `<record>/outcome.yaml`.
- [[ReviewAdjudicationAgent]] — two modes named: concern (default) and validate-review. Validate-review: several review outcomes feed one adjudication step; the kernel skips it when no review reports findings; the adjudicator writes the same role schema; surviving findings become one change request; the flow config declares whether the adjudicator's outcome triggers another author iteration. The built kernel has the adjudicator as a single optional step, not this multi-review merge.
- [[TaskEscalationAlias]] — per-agent escalation from config: any agent (implementer, QA, reviewer, adjudicator) may escalate after N launches of that agent in the flow.
- [[ReviewBoundsAndLaunchAccounting]] — the per-agent launch count also drives per-agent escalation; under adjudication the adjudicator's surviving-findings verdict is the change request.
- [[ConfigurableFlowsAndOptions]] — a flow step names its role schema, outcome path and escalation policy; the flow maps each outcome to its next step, including whether it triggers another author iteration.
- [[ctxOnly:OverallFlowDiagram]] — task-flow diagram gains the review-adjudication node and the per-agent escalation input.

**Uncommitted (2026-11-30)**

- [[MultiRepoProjects]] — redefined: the repo config selects the mode (`gitBackEnd`) — one plain git repo or one of the multirepo backends — instead of listing repos through an existing manifest format. A multirepo backend references its own layout config from the repo config; the backend is a CLI that does every factory operation atomically, chosen by research/PoC/install/select (workspace-cli, grove, multree as non-limiting examples) on functionality, implementation effort and maintenance/reputation, DIY only if nothing fits. Per-repo goal branch, per-repo worktree (or one copy-on-write tree), combined-tree gates and all-or-none landing stay. The rule "prompts and schemas name repos only through templates" is dropped.
- [[MultiRepoProjectsIfPrompt]] — new: in multirepo mode, developers, architects, stewards and PM get a prompt note that the cwd is a multirepo checkout backed by XYZ, with a link to a short doc; research and PoC agents do not.
- [[MultiRepoProjectsDogFeed]] — new: bootstrapping launches alternate single-repo and multirepo, the operator adding a few dummy repos to the local checkout.

## 1. Architect flow ownership — traced to prompts and output shapes

[[ArchitecturalResponsibilitiesPrompt]] requires each responsibility to appear in the architect flow's prompts and output shapes. Today most of them do not.

| Slug | State | Gap |
|---|---|---|
| [[ArchDesign]] | partial | `architect-assignment.md` names "above-task tradeoffs" and `architect-bounds.md` allows "prose only for rationale and tradeoffs". No prompt asks for the chosen design, the options weighed or tradeoff highlights for the operator. The outcome has only `summary`, so the iteration summary has nothing to render tradeoffs and key decisions from (StatusAndDashboard now expects them). |
| [[ArchPlanDeliveryAndMaintenance]] | differs | `plan-standard.md` allows one bullet per task and says "Leave out: area breakdown, edge-case lists, ordering steps … the PM derives the edge cases". There is no design part (decomposition, flows, edge cases, blast radius). `pm.md` derives edges from the done-when instead of carrying design text. No design selectors in the task file, no kernel extraction, no PM validation step ([[PlanToTaskReconciliation]]). `review-architect.md` reviews bullets, not design. |
| [[ArchTraceableDelivery]] | missing | No delivery-status file, line grammar or coverage/staleness check. The live shape is the outcome's `intentStatus` (`architect-goal.md`: "one entry per intent section", works / not-built / friction; the schema keeps `section` as a fallback and `slug` optional). Slug parsing exists in the kernel; the `slug-footnote` branch is mid-flow and unreviewed (bootstrap/LOG.md, 2026-11-28). Nothing converts the status when the goal is done. The saga split is missing too: per-epic files owned by subarchitects, with pointer rows in the top file. |
| [[ArchScopeFocus]] | partial | The only trigger is `saga-reminder.md` past `sagaTaskCount: 20`. The pack carries no codebase-size or design-complexity signal, and no prompt offers the TBD-slugs option. Shipped `hierarchy.depth: 1` turns the saga option off by default, while INTENT's default is recursion 1 (= depth 2). |
| [[UncertaintyHandling]] | partial | `plan-standard.md` has milestone-level deferral (`awaits: <spike>`) keyed to plan milestones, not intent slugs. "Needs architect adjudication" is not distinguished from "waits on a task". |
| Software list ([[ArchClean]] … [[ArchFastCICD]]) | partial | No project-type fragment mechanism: software text sits inline in the base architect prompt (`architect-turn.md`: test runtimes, "clean-code breach"). No architect prompt asks about compaction/reuse, stack or CI/CD scope; `clean-code.md` is written for implementers. |
| [[NotwithstandingModelCostOptimization]] | conformant | The architect and the status review run on the architect alias. The pack preparer and the assessor judge relevance only. One overreach: 2.1. |
| [[ConfigurableArchitectFlow]] | built | `architecture.flows` per launch reason; extra steps by config. The report to the operator is `summary` + concerns only (see ArchDesign). |
| [[SelfBuildArchitectFlowRotation]] | partial | `plugins/self-improve/prompts/status-review.md` tests status claims only ("tests claims, not cost"): no codebase review, one agent. |
| [[SagaDepthAndLiveProof]] | unproven | No live multi-epic goal; `saga-live-runbook` is unlanded. |

## 2. Flow and role boundaries

- **2.1 Plan checker re-traces the intent.** `plan-checker.md` says "Read the intent … Trace every requirement into the repository", and "a requirement has no plan item" is an `architect` verdict. Intent coverage now belongs to the architect flow's delivery status (not a plan-checker concern). The task-tier checker should judge plan items against the repo, not re-derive coverage every round.
- **2.2 One outcome schema for every role.** [[KernelSchemas]] requires one schema per role, built as a hierarchy over a shared base, with a step accepting only its role's fields. `src/kernel/types/outcome.ts` is instead "one schema for every step", with ~20 role-only optional fields (architect, plan checker, plan review, PM routes, CI/CD concern …). Prompts render role-tailored examples, but validation accepts any role's fields on any step, and QA has no schema of its own.
- **2.3 PM prompt multiplexes six jobs.** `pm.md` (143 lines) carries derive, steer routing, follow-ups, stall, concerns and plan-check rules, while each turn uses one of them. Every PM turn pays for all six and loses focus ([[ctxOnly:ContextAndFocus]]).

## 3. Docs

- **`skills/run-factory/SKILL.md` §5** says "The architect reads [a steer] at the next boundary and answers": stale against PM triage. `kernel.md` §Steering is correct.
- **Vocabulary**: the skill docs do not use the new INTENT terms (delivery status, resume vs relaunch, design part of the plan). A comment in `src/kernel/epic-summary.ts:41` still cites the deleted `docs/ideology.md`.
- **Closed since the previous GAPS**: [[RootReadme]] (root README exists; the plugin README went from 705 to 56 lines), [[PromptGuide]] (overlay order and dry-run in SKILL.md §6).

## 4. Schemas and interfaces

- **Delivery status**: the grammar, the coverage and staleness check, and the dashboard feed are missing (§1). `intentStatus` and `iterations/<n>/intent-status.json` should then derive from it or retire.
- **Delivery status in a saga**: no per-epic file or pointer-row grammar (§1).
- **Plan design part**: markdown with no grammar, by design. The task file has no field for design selectors, and nothing extracts or validates them (§1, ArchPlanDeliveryAndMaintenance).
- **Outcome schema**: per-role hierarchy (2.2).

## 5. Config

- **`hierarchy.depth: 1`** is shipped (§1, ArchScopeFocus).
- **Self-build `.factory/repo.yaml` has no `devPipeline`**: goal `full` stopped twice on a flaky-CI/CD concern with no pipeline to run it ([[FeatureCICDConcern]]; bootstrap/LOG.md, extra launches 1–2).
- **Pre-flight drops a failing leg and rewrites the fallback chain instead of failing** (owner steer `79fe7274`, still in the inbox; [[SupportedHarnesses]]). INTENT says legs are probed but not what a failed probe does.
- **Multirepo is inferred from `manifest:`, not selected** ([[MultiRepoProjects]]): `repo.yaml` takes `manifest` (a repo XML path; projects are checkouts beside the manifest repo) and has no `gitBackEnd`; no backend-native layout config is referenced; no backend choice is recorded — the per-repo worktrees, combined gates and landing are DIY (`src/kernel/worktree/`, `src/kernel/integrate/landing.ts`). `.factory/repo.yaml` sets no manifest: single-repo only.
- **No multirepo cwd note in agent prompts** ([[MultiRepoProjectsIfPrompt]]): prompt vars carry per-repo `worktrees` (`test/kernel/multirepo-prompts.test.ts:93` names both in the implementer prompt), but no prompt says the cwd is a multirepo checkout or links a backend doc.
- **No multirepo dogfeed** ([[MultiRepoProjectsDogFeed]]): every `bootstrap/run/*.yaml` is a single-repo variant; nothing adds dummy repos to the local checkout.

## 6. Run state

Goal `full`, iteration 7 open: 51 pending, 10 parks. Unreviewed branches are held (`auth-probe`, `status-json-fresh`, `saga-holdback`, `slug-footnote`, `saga-live-runbook`, …). Parallelism stays below the cap (steer `e33edccf`).
