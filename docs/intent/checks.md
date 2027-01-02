# Checks

- [[NoRestrictionWithoutIntent]] **No restriction without explicit INTENT approval.** The kernel imposes no restriction on agents, tasks, launches or merges that INTENT.md does not name explicitly. Forbidden unless a slug here explicitly approves it: policing where an agent writes (containment or snapshot checks of any kind), scrubbing or allowlisting the environment, withholding a brief or outcome from an agent's own working directory, parking, freezing or failing a task or launch for an infrastructure fault, a queue limit that turns waiting into failure, refusing a launch for findings that do not stop a required role from running, and any override command invented to escape a check INTENT never approved. A restriction found in code but not named here is a defect: remove it, do not work around it. When in doubt, proceed and note — never restrict first and justify later.

- [[KernelCheckContract]] The kernel's default is to proceed. Beyond parsing an agent's output and running the repo's declared gates, a kernel check on agent work stays only while its recorded real catches outnumber its false alarms.
    - A hit is one message to the next agent on the task, who fixes it, keeps it or answers it. The answer settles it for good. A hit never parks, freezes or blocks a merge by itself.
    - What a check cannot decide passes: incomplete evidence, its own error or its own timeout is a note.
    - One bad item rejects that item, never the work delivered beside it.
    - What the kernel can do itself it does, instead of rejecting an agent for not doing it.
    - A false alarm is cured by narrowing or removing the check, never by adding an override for it.

- [[ArchTest]] Tests: meaningful testing of observable behavior and of non-trivial internal behavior.
- [[RealInteractionTests]] Tests exercise real system interactions: processes, the file system, version control, local network, databases, and the tools the project drives. A fake stands in only for what a test cannot run or what costs money per call (e.g. model calls, paid services). End-to-end tests cover each main user flow on the real system.

- [[TestsEarnTheirPlace]] A test stays only while it earns its place: it protects behavior or a contract somebody relies on, fails for a plausible defect, and survives a change of the implementation.
    - A new case first extends the test that covers the area. Near-duplicates are merged; cases that can only fail because the implementation, a mock or incidental wording changed are removed.
    - It gives the same answer on a busy machine, in any order and beside other tests (see TimeoutDetectsHang).
    - The suite is judged by the defects it would catch, not by its size. The same protection in fewer lines is progress.
    - In the task flow this is QA's to uphold (see DefaultTaskFlow).

- [[CiAntiDuplicateAndDeadPromptCheck]] Part of repo CI/CD runs a simple anti-duplicate check (find a reusable TypeScript lib/utility) to prevent duplicates. Deterministic checks prove no fragment, prompt or include is dead: the include graph is identified and unused includes purged, every top-level template lists its valid variables and defaults, and an include variable is valid only if defined in at least one top-level inclusion chain (intersection and superset reported). Prefer existing tools.

- [[TreeKeyedGateCache]] A tree is judged once: a gate result is keyed by the tree it ran on, and the result and log go to the agents that follow.
    - Gates use no model calls and no API calls, except to start and follow an asynchronous gate (see AsyncGates), and are reasonably fast: the factory's full suite may take up to ~5 min run alone; slow gates run only case by case. Gates that cannot share the machine are limited with ConfigSemaphores rather than left to time out under load.
    - Skip the merge-check when the merged tree equals the checked tree; make the factory's suite safe in parallel worktrees (ports, caches, build dirs per worktree).

- [[TestSlowFast]] In many projects, it is not realistic to execute all gates/tests for each merge. To support that, factory have a config paramemeter: slowFastGate = off|steer|separate , and allow to specify launch point for fast gate and launch point and/or prompt for slow gates. Slow gates ~ "nightly comprehensive test on main". If != off, QA agent has easy to separately overlay prompt portion to perform risk prioritized feasible testing from slow gate. Tester agent is executed by KERNEL at the beginning of each launch (but may take longer - then skipped). if concerns found, either current iteration steered with concerns, or current build paused by kernel, it execute up to configured (default NSeparateIt) goal to address concerns. No tester on feature branch while separate its running.

### Test timing

- [[TimeoutDetectsHang]] A timeout detects a hang. It never judges performance, so a slow or busy machine does not turn a test red.
    - Limits are generous: one that is too long costs time only when something really hangs, one that is too short causes a false failure whenever the machine is busy.
    - Tests wait for a condition, not for a fixed time. A test's limit comes from the expected time of the operations it uses, not from a number of seconds that worked on one machine.
    - This removes failures caused by slowness. Races, order dependence and shared state are defects to fix (see FlakyGateFailure).
- [[MeasuredHostSpeed]] At the start of a run the factory's test runner measures the key operations its tests depend on (e.g. starting a process, a file write that reaches the disk, a commit), on this machine and under its present load. Limits follow from that: expected time × measured slowdown × safety margin.
    - A fast machine never shortens a limit below its base value. After a timeout the measurement is repeated, because the load may have changed.
    - Other projects may opt in. The preferred interface is a well-known command-line tool or library that the kernel uses itself (e.g. hyperfine); otherwise the kernel offers its measurements through the CLI.
- [[RetryTimeoutsOnly]] The test runner repeats a test case that timed out, and the case turns red only after N timeouts in a row (configurable, default 3). A failed assertion or a crash is red at once and is not repeated by the runner. A pass after a timeout is green and is recorded as a flaky-test concern (see FlakyGateFailure).
- [[ComputedSuiteLimit]] The time limit of a whole suite, and of the gate that runs it, is computed for each run: the expected durations of the selected tests, spread over the workers, scaled by the measured host speed, with room for the repeats. A test with no recorded duration counts with a generous default. Queue wait is not part of it (see QueueWaitNotCounted).
- [[EndToEndDuration]] End-to-end tests measure their end-to-end time per user flow and record it with the host speed of that run, so that runs on different machines can be compared (see TestRuntimeTracking). A slowdown beyond the usual spread is raised as a concern; it does not fail the test.
