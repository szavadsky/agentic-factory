# Parallel execution

### Parallel execution
- [[MaximumParallel]] The only limits are the DAG and semaphores, with the resource minimums and backpressure configured for them (see [semaphores-leases.md](semaphores-leases.md)).
- [[KernelTurnsDoNotBlockAgentParallelism]] In practice, kernel work, git hygiene, etc. consume some time between agentic turns, so more tasks can be in flight than the maximum allowed number of agentic turns.
- [[ParallelPriorityKernel]]
    - All CICD gate repairs. A gating red holds new dev turns, not merges; a flaky, slow or pre-existing failure holds neither (see CICDBlocking, FlakyGateFailure).
    - Finish started task flows; tasks deeper in the flow get priority. A task that continues a kept branch counts as started (see AgenticParkAndKeptBranches).
    - PM/architect order: the plan sequence is an explicit schema field on the task, used as a tiebreak after the kernel priorities above.
- [[DAGAgentic]] Architects and PM
    - Agents define priorities: CICD repair, clean code and technical debt, uncertainties, risks, early integration, E2E flows first.

### Stopping and debt

- [[DoneCriteriaAndDebtTracking]] The architect is incentivized to stop: goal met → done; no infinite continuation.
    - Stop criteria, stated in the prompt: the goal is met, or no more meaningful development is possible without owner feedback; no new technical debt, no slop, clean-code principles met. A goal's own formal acceptance criteria apply when it has them.
    - Done = shippable and tested: maintainable code satisfying repo rules; no new technical debt (clean code, coverage rules satisfied); no known bugs; comprehensive testing; workmanship aligned with intent. Debt about wording and structure may close with a sweep per milestone; behavior and test debt keep a task. Done detection sees open debt; the summary shows the distance (pending, parks, open debt), and that distance shrinks before new milestones open. Deferred tasks (see ExecutionReview) do not hold done; the summary counts them.
    - The architect owns the debt policy and the done decision — agentically, as part of the intent-vs-repo assessment; debt that needs no direction change is scheduled below him (see ConcernsFunnel). The kernel shows open debt; it does not block done.
    - When a new iteration starts on an existing goal, the architect first reviews the implementation for technical debt and gaps (from compacted or de-novo context), then plans; a resume after an interrupt does not involve him (see IdempotentCrashResume). Historic debt may need addressing to enable the goal; the goal creates no new debt. Observed inefficiencies and debt are reviewed against the intent, and the valid ones are fixed or optimized.
    - The architect may authorize temporary technical debt; it is removed by the end of the same goal.
