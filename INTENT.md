# Agentic software factory — INTENT

Everything above **Mechanics** is intent: built and tested. **Mechanics** are defaults, built as written; the architect may change one on evidence, recording why.

- [Vision](intent/vision.md) — high-level intent and domain-agnostic flows
- [Scalability and sagas](intent/scalability-sagas.md) — scale tiers, scope escalation, the saga chain
- [Model economics and focus](intent/model-economics.md) — model tiers, costs, context and focus
- [Actors](intent/actors.md) — kernel, architect flow, PM, steward, infra, tester
- [Architect chain](intent/architect-chain.md) — architect role and architect flow ownership
- [Clean code rules](intent/clean-code.md) — ArchClean, ArchCompact, CleanCodeGuidelines
- [Checks](intent/checks.md) — gate cache, fast/slow gates, prompt and duplicate checks
- [Continuous integration](intent/continuous-integration.md) — CI/CD failure handling on the feature branch
- [Overall flow](intent/overall-flow.md) — end-to-end flow diagram, launch bounds, DAG dispatch
- [Iteration](intent/iteration.md) — architect iterations, merge ladder, crash resume
- [Concerns and remarkables](intent/concerns-remarkables.md) — the concerns funnel and remarkables calibration
- [Task flow](intent/task-flow.md) — default task flow, task contract, review bounds, parking
- [Schemas and plan](intent/schemas-plan.md) — kernel schemas, plan-to-task reconciliation
- [Configuration](intent/configuration.md) — configurable flows and options in three layers
- [Prompts](intent/prompts.md) — templating engine, overlays, the prompt variable contract
- [Context economy](intent/context-economy.md) — same-context rule, compaction, the context pack
- [Steering](intent/steering.md) — steer mailbox, steer triage, intent-change steers
- [Parallel execution](intent/parallel.md) — maximum parallel, the DAG, stopping and debt
- [Observability and dashboard](intent/observability-dashboard.md) — status, the dashboard, usage and test-runtime tracking
- [Harnesses, quota and fallback](intent/harnesses-quota.md) — supported harnesses, kernel routing, quota fallback
- [Workspace, git and repos](intent/workspace-git.md) — worktrees, mechanical commits, merges to the goal branch, multi-repo
- [Sandbox, OS and artifacts](intent/sandbox-artifacts.md) — process sandbox, multi-OS support, artifact backends
- [Stack and delivery](intent/stack-delivery.md) — the TypeScript stack, plugin delivery, repo docs
- [Dogfooding](intent/dogfooding.md) — how the factory is bootstrapped by running itself
- [Mechanics](intent/mechanics.md) — defaults, not intent (see the rule above)
- [Factory own Gates](intent/factory-gates.md) — the factory's own gates; defaults, not intent
- [Glossary](intent/glossary.md) — terms
