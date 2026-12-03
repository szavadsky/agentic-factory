# Gaps — high-level review

What differs from [INTENT.md](INTENT.md) in the factory's prompts, flows, docs, schemas and interfaces.

- **Basis**: `c7278ba5` (head after the scalability goal's merges), spot-checked against `main` at `6c351f1f`. Kernel internals were not read except where an entry names them.
- **Paths**: relative to `plugins/software-factory/` unless they start with `plugins/`, `docs/` or `.factory/`.
- Delete an entry in the change that closes it.

## 1. Architect flow ownership — traced to prompts and output shapes

[[ArchitecturalResponsibilitiesPrompt]] requires each responsibility to appear in the architect flow's prompts and output shapes. Today most of them do not.

| Slug | State | Gap |
|---|---|---|
| [[ArchDesign]] | partial | `architect-assignment.md` names "above-task tradeoffs" and `architect-bounds.md` allows "prose only for rationale and tradeoffs". No prompt asks for the chosen design, the options weighed or tradeoff highlights for the operator. The outcome has only `summary`, so the iteration summary has nothing to render tradeoffs and key decisions from (StatusAndDashboard now expects them). |
| [[ArchPlanDeliveryAndMaintenance]] | differs | `plan-standard.md` allows one bullet per task and says "Leave out: area breakdown, edge-case lists, ordering steps … the PM derives the edge cases". There is no design part (decomposition, flows, edge cases, blast radius). `pm.md` derives edges from the done-when instead of carrying design text. No design selectors in the task file, no kernel extraction, no PM validation step ([[PlanToTaskReconciliation]]). `review-architect.md` reviews bullets, not design. |
| [[ArchTraceableDelivery]] | partial | Delivery status exists (`src/kernel/delivery-status.ts`: line grammar, coverage and staleness check, per-epic `epics/<epic>/delivery-status.md` with pointer rows, `done` gate, dashboard feed); `intentStatus` is gone. Nothing converts the status when the goal is done. |
| [[ArchScopeFocus]] | partial | The only trigger is `saga-reminder.md` past `sagaTaskCount: 20`. The pack carries no codebase-size or design-complexity signal, and no prompt offers the TBD-slugs option as the alternative to a saga. |
| [[UncertaintyHandling]] | partial | Delivery-status `tbd` rows defer a slug, and `awaits: <spike>` in `plan-standard.md` defers a milestone. No prompt ties `tbd` to an open question that needs architect adjudication, as distinct from a slug waiting on a task. |
| Software list ([[ArchClean]] … [[ArchFastCICD]]) | partial | No project-type fragment mechanism: software text sits inline in the base architect prompt (`architect-turn.md`: test runtimes, "clean-code breach"). No architect prompt asks about compaction/reuse, stack or CI/CD scope; `clean-code.md` is written for implementers. |
| [[NotwithstandingModelCostOptimization]] | conformant | The architect and the status review run on the architect alias. The pack preparer and the assessor judge relevance only. One overreach: 2.1. |
| [[ConfigurableArchitectFlow]] | built | `architecture.flows` per launch reason; extra steps by config. The report to the operator is `summary` + concerns only (see ArchDesign). |
| [[SelfBuildArchitectFlowRotation]] | conformant | Odd iterations run the status review and a separate codebase review (`plugins/self-improve/config/process.yaml`, `prompts/status-review.md`, `prompts/codebase-review.md`); the architect answers every numbered finding of both in `statusReviewAnswers`. |
| [[SagaDepthAndLiveProof]] | unproven | The runbook landed (`plugins/self-improve/skills/run-self-improve/saga-live-proof.md`); no live multi-epic goal has run it. |
| [[PlanToTaskReconciliation]] | differs | Architect output is input for the PM to pass on, not for the kernel to mechanically enforce; every agent output format must be at least agentically repaired, never a launch-killer. Evidence: commit-messages i1+i2 both ended blocked-by-user on plan.md:7 register row `- none — goal-level plan only; no epics.` (boundary-saga.ts:243-248 findings → blocked; register.ts:161 grammar). Plan and plan-check must judge technical merit, not output-format peculiarity. |

## 2. Flow and role boundaries

- **2.1 Plan checker re-traces the intent.** `plan-checker.md` says "Read the intent … Trace every requirement into the repository", and "a requirement has no plan item" is an `architect` verdict. Intent coverage now belongs to the architect flow's delivery status (not a plan-checker concern). The task-tier checker should judge plan items against the repo, not re-derive coverage every round.
- **2.2 One outcome schema for most roles.** [[KernelSchemas]] requires one schema per role, built as a hierarchy over a shared base, with a step accepting only its role's fields. QA (`qaOutcomeSchema`) and plan review have their own schemas, but `src/kernel/types/outcome.ts` `outcomeSchema` is still "one schema for every step", with ~20 role-only optional fields (architect, plan checker, PM routes, CI/CD concern …). Validation accepts any of those fields on any step that uses it.
- **2.3 PM prompt multiplexes six jobs.** `pm.md` (151 lines) carries derive, steer routing, follow-ups, stall, concerns and plan-check rules, while each turn uses one of them; only the epic and attribution blocks are conditional. Every PM turn pays for all six and loses focus ([[ctxOnly:ContextAndFocus]]).
- **2.4 Architect output is input for the PM to pass on, not for the kernel to mechanically enforce.** Every agent output format must be at least agentically repaired, never a launch-killer. Evidence: commit-messages i1+i2 both ended blocked-by-user on plan.md:7 register row `- none — goal-level plan only; no epics.` (boundary-saga.ts:243-248 findings → blocked; register.ts:161 grammar). Plan and plan-check must judge technical merit, not output-format peculiarity.

## 3. Docs

- **`skills/run-factory/SKILL.md` §5** says "The architect reads [a steer] at the next boundary and answers": stale against PM triage. `kernel.md` §Steering is correct.
- **Vocabulary**: the skill docs use "delivery status" (`kernel.md`) but not the INTENT term "design part of the plan".

## 4. Schemas and interfaces

- **Delivery status**: nothing converts it when the goal is done (§1).
- **Plan design part**: markdown with no grammar, by design. The task file has no field for design selectors, and nothing extracts or validates them (§1, ArchPlanDeliveryAndMaintenance).
- **Outcome schema**: per-role hierarchy (2.2).

## 5. Config

- **Pre-flight drops a failing leg and rewrites the fallback chain instead of failing** (owner steer `79fe7274`, still in the inbox; [[SupportedHarnesses]]). INTENT says legs are probed but not what a failed probe does.
- **Multirepo backend choice is open** ([[MultiRepoProjects]]): `repo.yaml` selects the layout with `gitBackEnd` (`git` or `{name, layout}`) and the registry implements `repo-xml` over the existing repo XML path; no backend-native layout is chosen yet, and the per-repo worktrees, combined gates and landing stay kernel-side (`src/kernel/worktree/`, `src/kernel/integrate/landing.ts`).
- **No multirepo cwd note in agent prompts** ([[MultiRepoProjectsIfPrompt]]): prompt vars carry per-repo `worktrees` (`test/kernel/multirepo-prompts.test.ts:93` names both in the implementer prompt), but no prompt says the cwd is a multirepo checkout or links a backend doc.
- **No multirepo dogfeed** ([[MultiRepoProjectsDogFeed]]): every `bootstrap/run/*.yaml` is a single-repo variant; nothing adds dummy repos to the local checkout.
