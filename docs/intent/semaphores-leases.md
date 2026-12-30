# Semaphores and leases

### Semaphores and leases

- [[MachineWideSemaphores]] The semaphores of ConfigSemaphores hold across processes. Every launch, gate script, agent-run command and hand-run script of one user on one machine counts against the same maximum: a limit that only one kernel process sees does not protect the machine, because agents and people start builds and tests too.
    - A semaphore declared in the local config is shared by everything on the machine. One declared by a repo is shared by all worktrees and launches of that repo, and is separate from a semaphore of the same name in another repo.
- [[SideBySideWork]] Several factories, and development that does not use the factory, can run in parallel on the same machine. They may share a semaphore set, and then count against the same maximums.
- [[LeaseLifetime]] A **lease** is what a process holds while it uses capacity: one permit from each semaphore it names, plus the resources it reserves (see ResourceRequests).
    - A lease belongs to a live process. Once that process is dead, however it died, the lease is void and its capacity is free again, with no cleanup by hand. A reused process id does not keep it alive.
    - In factory code a lease is bound to a scope (RAII): it is released when the scope ends, on every path.
    - Everything a lease asks for is granted together or not at all, so two waiting processes never hold what the other needs. Waiting requests are served by priority (see ParallelPriorityKernel), then by arrival; small requests do not pass a large one forever.
- [[ResourceRequests]] A semaphore is a maximum. A lease may also ask for a minimum: free cores, free memory, and overall CPU availability in percent. Compile and test gates have such minimums, set in config.
    - What live leases have reserved counts as used, beside the measured load: work that has just started does not show in the measurement yet.
    - A held lease's reservation counts for one minute after its grant; after that the measured load stands for the work it started.
    - When resources are short, the request waits up to a configured limit, and status shows what it waits for. Reaching the limit is an infra failure (see InfraAgent), never a red gate.
    - A minimum that the machine can never meet is reported at pre-flight.
- [[LeaseCli]] The factory CLI gives a lease to any script, in shell, PowerShell, Python or another language, the same way on Linux, macOS and Windows. The documentation has an example to copy for each.
    - Command form: run one command under a lease. Output and exit code pass through, and the command's processes end with the lease.
    - Script form: take a lease that covers several commands. It belongs to the calling script, the parent process of the CLI call, until the script releases it or dies.
    - Where the factory is not installed, the script runs its commands without a lease. The documented examples include this fallback.
    - Where the factory code is available but the factory is not used, a script needs only a minimum config (a portion of the factory config) and does not load the full factory code.
- [[NoDeadlocksSemaphore]] The semaphore system never allows a deadlock. Every semaphore belongs to a tier:
    - 0: agentic runs, the top tier;
    - 5: test executions;
    - +10 (10, 15): internal, for tests that override the real top-level semaphores.
    - The tier is a field of the semaphore in config. Its default is 0 for what an agent's turn takes (overall, harness, subscription, flow step, agent) and 5 for what a gate or a script takes.
    - Acquisition through the API is atomic, all (fallback aware) or nothing: nothing is acquired while waiting.
    - Acquiring a semaphore of a higher tier (e.g. 0) while one of a lower tier (e.g. 5) is held is a deterministic exception (a bug).
    - Acquiring at the tier of the lowest one already held is a no-op when all the requested semaphores are already held, and a deterministic exception (a bug) when it would add any.
- [[NestedLease]] A gate script takes its own lease, so it is also limited when an agent or a person runs it; the kernel takes a lease for each gate it runs. A request made inside work that already holds a lease, for what that lease holds, is covered by it: nothing is counted twice, and nothing deadlocks.
    - A lease is taken before the container or sandbox it covers is started.
    - A nested request for a lower tier (e.g. an agent's turn that starts a test gate) waits for it while the outer lease stays held. The tiers fix the order: a turn may wait for gate capacity, a gate never waits for turn capacity (see NoDeadlocksSemaphore).
    - How a nested request finds the outer lease (e.g. a lease id in the environment, or the parent processes) is an implementation decision.
- [[QueueWaitNotCounted]] Time spent waiting for a lease or for an asynchronous gate never counts against a gate, test or agent timeout. The kernel knows when a command it started is waiting, also when the script takes the lease itself. Queue wait and run time are recorded and shown separately; queue wait has its own limit.
- [[SemaphoreBackpressure]] Config may let one semaphore put backpressure on another: e.g. while gates are queueing, fewer new tasks start. It slows new starts only. Running work is never stopped, at least one start stays possible, and the pressure ends at a lower level than the one that triggered it, so it does not switch on and off.
- [[AsyncGates]] A gate may run elsewhere, on a hosted CI service or a custom CI server. Repo config names the commands that start it and ask for its state; the kernel knows no provider.
    - While it is pending it holds no local lease and no agent turn; the task waits and other work continues. A semaphore may still limit how many run remotely at once.
    - The id of the remote run is recorded: a resumed launch follows that run and does not start a second one. The result is keyed by tree like any gate result (see TreeKeyedGateCache).
    - Config says whether the merge waits for the result, or the result arrives later as a concern.
- [[ctxOnly:LeaseFoundation]] No daemon, and existing foundations before own code. A survey in December 2026 found no single tool that covers counting, release on process death, resource minimums, nested requests and all three platforms. The closest bases are an embedded database holding a lease table and the operating system's file locks; the CLI, the minimums and the nesting are ours to build.
