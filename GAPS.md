# Gaps — high-level review

What differs from [INTENT.md](INTENT.md) in the factory's prompts, flows, docs, schemas and interfaces.

- **Basis**: `c7278ba5` (head after the scalability goal's merges), spot-checked against `main` at `6c351f1f`. Kernel internals were not read except where an entry names them.
- **Paths**: relative to `plugins/software-factory/` unless they start with `plugins/`, `docs/` or `.factory/`.
- Delete an entry in the change that closes it.

## 1. Architect flow ownership — traced to prompts and output shapes

[[ArchitecturalResponsibilitiesPrompt]] requires each responsibility to appear in the architect flow's prompts and output shapes. Today most of them do not.

| Slug | State | Gap |
|---|---|---|
| [[ArchTraceableDelivery]] | partial | Delivery status exists (`src/kernel/delivery-status.ts`: line grammar, coverage and staleness check, per-epic `epics/<epic>/delivery-status.md` with pointer rows, `done` gate, dashboard feed); `intentStatus` is gone. Nothing converts the status when the goal is done. |
| [[NotwithstandingModelCostOptimization]] | conformant | The architect and the status review run on the architect alias. The pack preparer and the assessor judge relevance only. One overreach: 2.1. |
| [[ConfigurableArchitectFlow]] | built | `architecture.flows` per launch reason; extra steps by config. |
| [[SelfBuildArchitectFlowRotation]] | conformant | Odd iterations run the status review and a separate codebase review (`plugins/self-improve/config/process.yaml`, `prompts/status-review.md`, `prompts/codebase-review.md`); the architect answers every numbered finding of both in `statusReviewAnswers`. |
| [[SagaDepthAndLiveProof]] | unproven | The runbook landed (`plugins/self-improve/skills/run-self-improve/saga-live-proof.md`); no live multi-epic goal has run it. |

## 4. Schemas and interfaces

- **Delivery status**: nothing converts it when the goal is done (§1).
