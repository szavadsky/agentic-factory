# Glossary

## Glossary [[ctxOnly:Glossary]]

- **Goal**: one intent, one directory; relaunching the same directory is "the same goal".
- **Launch**: one run of the script, within its bounds (see LaunchBoundsAndDrain).
- **Resume / relaunch**: a resume continues an interrupted iteration with no architect (see IdempotentCrashResume); a relaunch is a new launch on an existing goal that starts at a boundary, where the architect's consult first reviews debt (see DoneCriteriaAndDebtTracking).
- **Delivery status**: the architect flow's per-slug map of the intent to how it is satisfied, planned or TBD (see ArchTraceableDelivery).
- **Iteration**: one architect plan and its implementation (see IterationAndCheckerLoops).
- **Saga / epic / task**: a task is one implementer session's worth (a story) and the unit of worktree, review and merge; an epic is a coherent part owned by one architect — the unit of architecture context; a saga is a goal with several epics.
- **Milestone**: a demoable, checkable achievement; the logical flow of development.
- **Spike**: a task whose product is knowledge (a finding, optionally a PoC); not merged by default.
- **Wave**: a set of work items without logical dependencies, executable in parallel subject to limits.
- **Script / orchestrator / kernel**: deterministic code. **PM**: the paper-pusher that converts the architect's bullet-point vision into actual tasks. **Reviewer**: the per-task agent after the implementer, prompt and context tailored to the review focus. **Steward**: the merge agent, invoked at wave end on conflicts or a red goal branch.
- **Concern**: a recorded debt, risk, uncertainty or design choice with a calibration (FYI / blocked-by-architect / blocked-by-user). **Remarkable**: anything different from or additive to the plan that deserves the next stage's attention; concerns are one kind.
- **Context pack**: the architect's index of status, commands and code facts — links by default (see ContextPackPreparer).
- **Front agent**: the cheap triage agent; it classifies the goal, implements trivial goals and prepares the context pack.
- **Boundary**: the point between iterations where the architect is consulted (after the plan checker) and where kept branches land.
- **Park / kept branch**: a task stopped without merging; its branch is kept so the work can continue or land.
- **Operator**: the session that sets the phase, launches, lands and reports incidents as steers (bootstrap only).
- **Pin**: the last-good factory build that a run executes from.
- **Goal branch**: the branch a goal's tasks merge into (see GoalBranchAndSteward).
- **Kernel records / artifacts**: what only the script reads and writes, vs what agents read and write (see KernelRecordsSeparation).
- **Semaphore**: a named counting limit on concurrent turns or gate runs (see ConfigSemaphores).
