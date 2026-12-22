# Checks

- [[NoRestrictionWithoutIntent]] **No restriction without explicit INTENT approval.** The kernel imposes no restriction on agents, tasks, launches or merges that INTENT.md does not name explicitly. Forbidden unless a slug here explicitly approves it: policing where an agent writes (containment or snapshot checks of any kind), scrubbing or allowlisting the environment, withholding a brief or outcome from an agent's own working directory, parking, freezing or failing a task or launch for an infrastructure fault, a queue limit that turns waiting into failure, refusing a launch for findings that do not stop a required role from running, and any override command invented to escape a check INTENT never approved. A restriction found in code but not named here is a defect: remove it, do not work around it. When in doubt, proceed and note — never restrict first and justify later.

- [[KernelCheckContract]] The kernel's default is to proceed. Beyond parsing an agent's output and running the repo's declared gates, a kernel check on agent work stays only while its recorded real catches outnumber its false alarms.
    - A hit is one message to the next agent on the task, who fixes it, keeps it or answers it. The answer settles it for good. A hit never parks, freezes or blocks a merge by itself.
    - What a check cannot decide passes: incomplete evidence, its own error or its own timeout is a note.
    - One bad item rejects that item, never the work delivered beside it.
    - What the kernel can do itself it does, instead of rejecting an agent for not doing it.
    - A false alarm is cured by narrowing or removing the check, never by adding an override for it.

- [[ArchTest]] Tests: meaningful testing of observable behavior and of non-trivial internal behavior.

- [[CiAntiDuplicateAndDeadPromptCheck]] Part of repo CI/CD runs a simple anti-duplicate check (find a reusable TypeScript lib/utility) to prevent duplicates. Deterministic checks prove no fragment, prompt or include is dead: the include graph is identified and unused includes purged, every top-level template lists its valid variables and defaults, and an include variable is valid only if defined in at least one top-level inclusion chain (intersection and superset reported). Prefer existing tools.

- [[TreeKeyedGateCache]] A tree is judged once: a gate result is keyed by the tree it ran on, and the result and log go to the agents that follow.
    - Gates use no API/model calls and are reasonably fast: the factory's full suite may take up to ~5 min run alone; slow gates run only case by case. Gates that cannot share the machine are limited with ConfigSemaphores rather than left to time out under load.
    - Skip the merge-check when the merged tree equals the checked tree; make the factory's suite safe in parallel worktrees (ports, caches, build dirs per worktree).

- [[TestSlowFast]] In many projects, it is not realistic to execute all gates/tests for each merge. To support that, factory have a config paramemeter: slowFastGate = off|steer|separate , and allow to specify launch point for fast gate and launch point and/or prompt for slow gates. Slow gates ~ "nightly comprehensive test on main". If != off, QA agent has easy to separately overlay prompt portion to perform risk prioritized feasible testing from slow gate. Tester agent is executed by KERNEL at the beginning of each launch (but may take longer - then skipped). if concerns found, either current iteration steered with concerns, or current build paused by kernel, it execute up to configured (default NSeparateIt) goal to address concerns. No tester on feature branch while separate its running.
