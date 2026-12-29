# Scalability and sagas

- [[ScalabilityTiers]] The factory auto-scales:
    - trivial — the whole goal handled by one cheap model launch;
    - task — a configured flow (one of several) of implementer, reviewer, etc.;
    - epic — multiple interdependent tasks, each in its own branch, with review, etc.;
    - saga — high-level goals map to software layers; split into a hierarchy, with orchestration agents (architects, PMs, plan checkers) instantiated per epic. For now: depth two at most (top architect plus one subarchitect level), and all tasks merge to the goal branch (single steward), no per-epic branch.

### Scope escalation

- [[TrivialGoalFastPath]] One cheap-but-capable **front** agent classifies the goal: trivial / task / bigger (epic, saga). It is not smart enough to decide how big "bigger" is — that is the architect's call.
    - Trivial: the same agent implements in the same session, reusing the context it built: after receiving the classification, the kernel sends a follow-up prompt with the location/branch. No loop.
    - Task or bigger: the same agent prepares the context pack — current status, relevant code facts; commands and their status come from the infra agent. Same context, same agent: no separate triage and context-pack steps.
- [[StandaloneTaskUpscope]] A standalone task does not reach the architect. If several task types are supported, a follow-up prompt asks the front agent for a YAML file naming the task type; then that type's mechanical orchestration runs. The last agent in the chain — the one producing the merge decision/concerns — receives in its prompt/schema the same task-scope definition that triage, architect, PM and architect reviewer have, and is asked whether the delivery is in scope. If not, the bigger flow is launched. The same when the task ends blocked, moot or with "do not integrate" (see TaskFlowEndings): there is no PM to decide, so the bigger flow starts from the concern and the kept branch.
- [[SagaArchitectPlanning]] Part of the architect prompt is the option to define epics: write high-level intent per epic and the scope of each responsible subarchitect (see SubarchitectIntentFromPlan). The top architect is responsible for the intent as a whole and may hold individual tasks/spikes (not preferable); it may add subarchitects and define their intents at any iteration, and at each iteration decides which subarchitects are involved.
    - Epic intents form a DAG. Subarchitects are launched with their intents to plan.
    - The PM of the top plan runs first: it takes out the top-level tasks and the list of subarchitects. The kernel launches the subarchitects active in this iteration, then a PM for each of their plans, the task flows, plan checkers for the sub-intents applicable to the iteration, and the steward when needed. Steers propagate from the top PM to sub PMs (and sideways to their architects). Plan checkers run bottom-to-top.
    - Once pre-architect orchestration is exhausted, architects run in two passes: bottom-to-top finds what has been done and the gaps, follow-ups and debt; top-to-bottom defines what to do. The first iteration has only top-to-bottom, the last (done) only bottom-to-top, the ones in the middle both.
    - Architect and subarchitect prompts share their common portions — bounds, completeness check, plan format, granularity, debt and stop rules — as templating fragments. Each adds only what differs: its scope (goal or epic), whom it reports to, and launch-specific reminders.
- [[SagaDepthAndLiveProof]] Hierarchy depth is bounded by config; two is the expected maximum. A subarchitect is split off only when the size/complexity of architecture context demands focus; until then the architect owns all planning and review down to task level. Untouched levels are not invoked. The split is the architect's call, prompt-based; past a configured number of tasks the prompt reminds him to consider a saga. Saga is proven with a live multi-epic goal.
- [[SagaEscalationChain]] Strict chain: task-level concerns go to the architect responsible for that epic (epic→architect may be many-to-one). The subarchitect filters and consolidates escalations into one brief upward; implementers and reviewers never reach past their architect. The top architect (the goal's) is the root of the chain; at depth 1 it is the only architect.
    - Each subarchitect owns the status summary of its iteration. The subarchitects are kept in the top plan; the top architect may leave out an architect whose job is done.

