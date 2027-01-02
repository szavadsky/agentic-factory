# Glossary

## Glossary [[ctxOnly:Glossary]]

- **Goal**: one intent, one directory; relaunching the same directory is "the same goal".
- **Launch**: one run of the script, within its bounds (see LaunchBoundsAndDrain).
- **Resume / relaunch**: a resume continues an interrupted iteration with no architect (see IdempotentCrashResume); a relaunch is a new launch on an existing goal that starts at a boundary, where the architect's consult first reviews debt (see DoneCriteriaAndDebtTracking).
- **Plan**: the architect's md file, his only output in an iteration (see MDPlanIsOnlyOutput).
- **Closing report**: the architect's last md file of a goal execution — delivered, or partially delivered and blocked (see ClosingReport).
- **Delivery status**: what the plan says about a goal slug — done, done with caveats, planned or TBD (see ArchTraceableDelivery).
- **Iteration**: one architect plan and its implementation (see IterationAndPlanCheckLoops).
- **Saga / epic / task**: a task is one implementer session's worth (a story) and the unit of worktree, review and merge; an epic is a coherent part owned by one architect — the unit of architecture context; a saga is a goal with several epics.
- **Milestone**: a demoable, checkable achievement; the logical flow of development.
- **Spike**: a task whose product is knowledge (a finding, optionally a PoC); not merged by default.
- **Wave**: a set of work items without logical dependencies, executable in parallel subject to limits.
- **Script / orchestrator / kernel**: deterministic code. **PM**: the paper-pusher that converts the architect's outline into actual tasks. **Reviewer**: the per-task agent after the implementer, prompt and context tailored to the review focus. **Steward**: a dedicated agent config may choose to repair conflicts or red gates, or to handle goal-branch CI/CD. Repairs do not wait for wave end.
- **Remarkable**: something different from or additive to the plan that the next stage should know; nobody has to decide anything. **Concern**: a claim that somebody above has to decide or act on; it ends with one recorded decision (see RemarkablesCalibration, ConcernsFunnel).
- **Context pack**: the architect's index of status, commands and code facts — links by default (see ContextPackPreparer).
- **Front agent**: the cheap triage agent; it classifies the goal, implements trivial goals and prepares the context pack.
- **Boundary**: the point between iterations where the architect is consulted (after the plan check).
- **Ending**: how a task flow ends — integrate; no commit (already done, or blocked or moot); do not integrate (see TaskFlowEndings).
- **Park / kept branch**: a task that was not integrated; its branch is kept so the work can continue or be integrated as it is (see AgenticParkAndKeptBranches).
- **Plan check / execution review**: the tech lead's two jobs. The plan check compares the plan with the repo before a full consult and at the natural end of an iteration; the execution review sets the course while tasks run (see TechLead, ExecutionReview).
- **On hold / deferred**: a task on hold waits for a decision of the architect, and what depends on it waits too; a deferred task is real work the goal stands without, set aside by the architect (see ExecutionReview).
- **Brief consult**: the architect settles the tech lead's questions in the plan, without the rest of the architect flow (see ExecutionReview).
- **Upscope**: the part of a task that goes beyond its scope; the delivered part merges, the rest becomes a follow-up (see TaskContract).
- **Operator**: the session that sets the phase, launches, lands and reports incidents as steers (bootstrap only).
- **Pin**: a recorded last-good factory build, used to recover when the live code cannot launch (see LaunchFromCheckout, BootstrapPinnedPromotion).
- **Goal branch**: the branch a goal's tasks merge into (see GoalBranchAndSteward).
- **Kernel records / artifacts**: what only the script reads and writes, vs what agents read and write (see KernelRecordsSeparation).
- **Semaphore**: a named maximum of concurrent turns, gate runs or other work, shared by all processes on the machine (see ConfigSemaphores, MachineWideSemaphores).
- **Lease**: the permits and reserved resources a live process holds; void once that process is dead (see LeaseLifetime).
- **Queue wait**: the time between asking for a lease and getting it; never part of run time (see QueueWaitNotCounted).
- **Backpressure**: a queue at one semaphore slowing new starts at another (see SemaphoreBackpressure).
- **Asynchronous gate**: a gate that runs elsewhere and is asked for its result (see AsyncGates).
- **Host speed**: how fast this machine performs the key operations at the start of a run (see MeasuredHostSpeed).
- **Tech lead / second opinion**: the tech lead is the orchestration role between architect and PM; he sets the course of the execution within the design and writes and alters tasks (see TechLead); the second opinion is the optional written review of the architect's output (see AdvisoryPlanReview).
- **Code reviewer / delivery reviewer**: the architecture-level reviewers of the code and of what the customer gets (see ArchitectureRoleAllocation); the task's own **Reviewer** is separate.
- **QA / user tester / review checker**: agents of the task flow — QA owns the tests, the user tester tries the product as a user would, the review checker tries to refute the reviewer's findings (see DefaultTaskFlow, ReviewAdjudicationAgent).
- **Harness profile**: the data that sets one harness apart — a partial harness entry shipped as one YAML file, overlaid by the repo and the run config; adding a harness is adding one (see AcpxDefaultAndAdapterPolicy).
