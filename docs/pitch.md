# Agentic software factory — pitch

A coding harness running a single session typically delivers one story, a few hundred lines of code. The factory is an orchestration layer above such harnesses, aimed at larger deliveries: a whole product or a major refactoring. It runs agents through ACP-compatible harnesses and through the omp RPC adapter. Runs can be steered and observed while they execute. A stopped launch resumes from state on disk, and work already merged is not redone.

![Key actors arranged as a pyramid where altitude is cost per call and width is call volume. From the top: the operator, the frontier architect flow once per iteration, workhorse orchestration agents, and parallel task flows in git worktrees. Artifacts on disk carry direction down and concerns up. A deterministic kernel launches and validates every agent. Agents run on configured harnesses, through ACP via acpx or the omp RPC adapter.](actors.svg)

## The problem

Each row below is a problem that appears when the delivery grows past a story. The historic answer is one of two things: a model spending tokens, or a human spending attention. Neither stays affordable as the delivery grows: the frontier tier costs roughly 40–80x the workhorse tier, and a coordinator model on its own spends about 15x the tokens of a chat.

|Problem as the delivery grows|What has been tried, and where it stops|Factory response|
|---|---|---|
|The task outgrows one context|One long session with a bigger window or a summary. Long contexts degrade — facts in the middle get lost — and every token is paid for at the session's price.|One focused task per session, with a context pack that indexes rather than pastes; compaction at the end of a turn while the cache is hot; workhorse models for defined work.|
|Several tasks must run at once|Parallel-agent workspaces: one session per worktree. The human sequences, reviews and merges, and conflicts surface at merge time.|A DAG under named semaphores; one worktree per task; gates once per tree; merges one at a time; a steward only on conflict.|
|Someone must decide what comes next, in what order|A coordinator model, or a detailed plan up front. Coordinator swarms spend tokens on mechanics and tend to take over hard work; detailed plans go stale and outgrow the code.|A deterministic kernel sequences the work; a frontier architect writes a directional plan and a delivery status once per iteration; a plan checker decides completeness; only boundaries reach the architect.|
|Quality must hold across parallel work|The author reviews its own work, or a reviewer with the same context. Self-preference bias favors the author's output, and more than half of review findings are not useful; the rest can loop.|Fresh-context review; QA owns the tests; gates keyed by tree; bounded rounds with a last call; optional adjudication that merges several reviews; concerns funnel up.|
|The work spans launches, days or quota windows|A script that restarts from scratch, or a human who re-plans after every stop. Work already merged is repeated or lost.|State on disk; resume after an interrupt, relaunch at a boundary; drain on a bound; kept branches; idempotent recovery.|
|The bill|Cheap models everywhere and lose on hard work, or frontier models everywhere at 40–80x.|Tiers bound to roles; escalation only for architect-flagged complexity or a deterministic failure rule; frontier attention at boundaries; waste measured per merged task.|

**Scale.** These rows map onto the goal sizes: trivial (one launch), task (one flow), epic (an architect plus a task DAG), saga (subarchitects per epic). The front agent picks the smallest rung, so structure is paid for only when the delivery needs it.

**Economy.** Two numbers shape the design: the 40–80x frontier gap and the ~15x cost of model coordination. So coordination is code and costs zero tokens, frontier work is rare and happens at boundaries, and waste is measured. Broken CI/CD, over-reaching reviews and unfocused tasks can waste more than half of the tokens spent, which is more than any choice of model saves.

## Actors

- **Kernel**: a deterministic script, not a model. It launches agents through harnesses and validates their artifacts against schemas. It dispatches the task DAG under named semaphores, owns git, worktrees and merges, and runs the gates. Its state is on disk.
- **Front agent**: a cheap model. It classifies the goal as trivial, task or bigger, implements trivial goals itself, and prepares the context pack.
- **Architect flow**: frontier tier, consulted once per iteration, after cheap agents prepare its context. The architect evaluates the repo against the intent. It writes a directional plan (design, tradeoffs, milestones, work bullets) and a **delivery status** that maps each intent slug to satisfied, planned or TBD. A plan review runs in a fresh context and is advisory. In a saga, subarchitects own the epics.
- **PM**: converts the plan into task files, a DAG and dispatch sets, repairs artifacts the kernel cannot read, and triages steers.
- **Task flows**: one git worktree per task. The implementer delivers the change plus a test, QA owns the tests, and the reviewer checks correctness and plan adherence. Gates run once per tree, and tasks merge into the goal branch one at a time as they pass. Workhorse models handle this volume. The escalation model handles only two cases: a task the architect flagged as complex when planning it (complexity is not size; a large scope is split into several tasks), and a task that goes wrong, escalated by a deterministic kernel rule. Escalation is also configurable per agent: after N launches, any agent in the flow can move to a stronger alias.
- **Plan checker, steward, infra agent**: workhorse-tier gatekeepers.
  - The plan checker decides whether the plan is complete, then either emits follow-up tasks or calls the next iteration.
  - The steward runs only on a merge conflict or a red goal branch.
  - The infra agent supplies the gate commands. When a check fails, it decides whether the cause is infra or the code is really red.
- **Review findings are treated as concerns.** Anthropic's ship review process and other review studies report that more than half of review findings are not useful.
  - In the default mode, the author applies a finding only if it is net positive and in scope, and otherwise explains why not.
  - In validate-review mode, selected by config, several reviews may run and a separate adjudicator merges their findings before the author sees them. The kernel skips adjudication when no review reports findings, and the adjudicator's outcome either triggers another author iteration or ends the round.
  - Every step delivers one outcome file, `outcome/<step>.yaml`, which the kernel validates against the step's schema.
- **Harness layer**: agents run on the harnesses the config assigns. See [Harness and model configuration](#harness-and-model-configuration).

![Concerns funnel next to relative cost per unit of work: kernel 0, simple 0.1–1x, workhorse ~2x, escalation ~20x, architect ~50x. A callout lists the sources of waste. Chips list the token-saving mechanisms.](economics.svg)

Concerns pass through stages in a fixed order: implementer → reviewer → PM / plan checker → architect → human. Each stage sees a different scope, and each one filters what it passes on.

Context is kept small in four ways:

- The architect's context pack is an index of links, not pasted content.
- A session is compacted at the end of its turn, while the prompt cache is still valid.
- Gates run once per tree.
- The gate result goes to the agents that follow.

## Harness and model configuration

![Roles bind to aliases. Config maps aliases to harness legs: omp through its RPC adapter, the other harnesses through ACP via acpx. Legs draw on subscription pools, and the kernel routes alternates, fallbacks and escalation around exhausted pools.](harness.svg)

- **ACP is the access layer.** Harnesses are reached through the Agent Client Protocol, with acpx as the headless client (persistent sessions, embeddable runtime). Adding another ACP agent takes configuration only, with no code change. Claude Code and Codex are reached through their ACP adapters.
- **One custom adapter.** omp's RPC exposes capabilities that ACP does not: compaction, fork, and subagents that can be addressed and steered over IRC. For that reason omp has its own adapter. A custom adapter for a harness that acpx already supports requires a recorded justification.
- **Roles reference aliases, not models.** The local config maps each alias to harness legs and subscriptions. No model or harness name appears in code. Pre-flight checks probe every leg (binary, effort, auth) before it is used.
- **Kernel routing.** The kernel switches models on retry, falls back to another leg in the same worktree on quota exhaustion or outage, and escalates when a task goes wrong. Quota is tracked per subscription pool, across aliases and launches, and each pool has its own semaphore.
- **Tested by rotation.** The operator rotates harnesses across launches: omp, OpenCode, Codex, pi, Claude Code, agy and Command Code. Harness-specific assumptions therefore get exercised and caught.
- **Session portability.** A session resumes within its harness. Across harnesses, a session can move only in some directions; when it cannot, the agent starts from the context pack.

## Goal sizes

![The front agent routes the goal into one of four columns. Trivial: the front agent implements it. Task: one task flow. Epic: architect, PM, and a DAG of tasks. Saga: a top architect, subarchitects and a PM per epic, all merging into one goal branch.](scaling.svg)

- **Four goal sizes.** The front agent picks the size.
  - A trivial goal costs one cheap launch.
  - A standalone task never reaches the architect. If the task turns out to be out of scope, it is upscoped.
  - An epic gets one architect consult per iteration.
  - A saga is split into epics owned by subarchitects, at most two levels deep. Subarchitects report bottom-up and receive direction top-down.
- **Parallel architect flows (option).** With `allowParallelArchitectFlows` set in a saga, an escalation owned by one epic drains only that epic and consults its subarchitect, while the other epics keep dispatching. A red goal branch, conflicts between epics and matters for the top architect still drain the whole goal. The option is off by default, and then every escalation drains the whole goal.
- **No fixed size limit.** A goal may span many epics and tens of tasks per iteration, across as many resumable iterations as it needs. The architect plans the road to completion with risk and uncertainty first. Details that cannot be settled yet wait for a spike; unblocked work proceeds meanwhile.
- **Parallelism is limited only by the DAG and semaphores.** Semaphores cap concurrent turns per subscription, harness, flow step or gate. Started work is prioritized to completion. Task branches are cut from the tip of the goal branch, which limits conflicts and the number of open worktrees.
- **Integration.** Tasks merge one at a time as they pass. Before every turn or check, the goal branch is merged into the task branch. A red CI/CD on the goal branch is repaired before other work is dispatched.
- **Multiple repositories.** Each repository gets its own goal branch. A task lands in every repository it changed, or in none.

## Resumption and failure handling

![A launch timeline with interruptions, resumes, a drain and a relaunch. Below it: the state kept on disk, and a failure escalation sequence that assigns each failure to the cheapest actor able to settle it.](resilience.svg)

- **Idempotent state.** Kernel records (journal, attempts, usage, session handles) are kept apart from the artifacts agents read and write (plan, delivery status, task files, outcomes, mailbox). There are two kinds of restart:
  - A launch after a crash, quota loss or reboot is a **resume**. Agents that stopped mid-flight restart in their worktrees with a resume prompt, and no architect is consulted.
  - A launch on a goal that stopped at a boundary is a **relaunch**. The architect first reviews debt and gaps, then plans.
- **Launch bounds.** Time, budget, subscription use, architect iterations and plan-checker rounds are launch bounds. When a bound is reached or the stop file appears, the factory drains: nothing new is dispatched, and work in flight finishes. A launch can be limited to one iteration for review, or run several iterations unattended.
- **Failure escalation.** Failures do not loop; each kind goes to a specific actor:
  - A turn with no usage and no output is a glitch. It is retried or failed over and does not count against the task.
  - Quota exhaustion is tracked per subscription pool and handled by the configured fallback.
  - Infra failures go to the infra agent, which fixes the cause or prescribes handling.
  - Red gates are adjudicated as caused by the task or pre-existing.
  - Conflicts go to the steward. Only unresolved conflicts reach the architect, and only issues that are blocked on the user reach the human.
- **Delivery reminders.** An agent that ends its turn without its deliverable is asked again, once by default. Parks and kept branches are agentic decisions, not turn counters. A kept branch that is complete and green lands at the next boundary.

## Other project types

The kernel requires nothing specific to software. A check is a shell script, judged by its exit code and log. Task types, flows, agents and prompts come from config. The kernel distinguishes only spikes (no code change expected) from development tasks. The same kernel supports:

- **Deep research**: spikes for library, codebase and web research, PoCs and specialized review. Slugs with open questions stay TBD until the architect decides them.
- **Loop-based optimization**: the architect selects promising directions and the PM issues research and implementation tasks. Results are merged, and the architect prunes directions that do not pay off.
- **Silicon and industrial design**: flows whose artifacts can be committed and checked deterministically.

## Steering and observability

- **Mailbox steering.** The user drops a steer file at any time, and the PM triages it as one of:
  - a task or spike
  - an intent edit
  - a hold until the next boundary
  - an urgent drain

  Running work is not interrupted, and every steer receives a response in the outbox.
- **Delivery status.** For each intent slug it records how the slug is satisfied, where it is planned, or why it is TBD. An HTML dashboard shows it alongside costs, turns and friction.
- **Metrics**: relative cost, tokens and wall time per merged task, and the share of wasted turns. Wasted turns are investigated by spikes, and their root causes are fixed.

## Related research

| Finding | Source | Design response |
|---|---|---|
| Multi-agent systems use about 15x the tokens of chat. | [Anthropic, multi-agent research system (2025)](https://www.anthropic.com/research/multi-agent-research-system) | Coordination is deterministic code and uses no tokens. Orchestration agents launch after cheap context preparation. |
| Multi-agent failures cluster in specification and system design, inter-agent misalignment, and task verification. | [Cemri et al., *Why Do Multi-Agent LLM Systems Fail?* (2025)](https://arxiv.org/abs/2503.13657) | Intent slugs with a delivery status. Kernel-validated schemas and single-source prompt templates. Tree-keyed gates, QA, review and a plan checker. Bounded loops. |
| Parallel-writer swarms see little adoption. Setups in which several agents contribute intelligence while writes stay single-threaded do work. | [Cognition, *Don't Build Multi-Agents* (2025)](https://cognition.com/blog/dont-build-multi-agents); [*Multi-Agents: What's Actually Working* (2026)](https://cognition.com/blog/multi-agents-working) | One writer per worktree. QA and review contribute from separate contexts. Integration is serialized: one gated merge at a time. |
| A fixed three-phase pipeline is competitive with complex agents at lower cost. | [Xia et al., *Agentless* (2024)](https://arxiv.org/abs/2407.01489) | Configured, bounded flows. Agentic judgement only at decision points. |
| LLM judges favor their own outputs. | [Wataoka et al., *Self-Preference Bias in LLM-as-a-Judge* (2024)](https://arxiv.org/abs/2410.21819) | Every review runs in a fresh context. Config can assign a different model per step. |
| Models use information in the middle of long contexts poorly. | [Liu et al., *Lost in the Middle* (2023)](https://arxiv.org/abs/2307.03172) | Focused tasks for workhorse models. A context pack that indexes rather than pastes. |

## Related tools

The factory is an orchestrator, so it is closest to the parallel-agent workspaces and the LLM-coordinated swarms. The table separates what each category does, the limit its users report, and the part of that limit the factory addresses. It does not claim the factory replaces any of them: harnesses remain the execution layer.

|Approach (examples)|What it does|Known limits|What the factory does|
|---|---|---|---|
|Single-session harnesses (Claude Code, Codex, OpenCode, omp, pi)|Runs one agent loop against the working tree; the user steers it in conversation.|One context: long-horizon work degrades. No plan across tasks, no parallel integration, no gate or merge policy.|Uses the harness as the execution layer and adds the plan, DAG, worktrees, gates and merges around it. Config assigns a harness to each role.|
|Parallel-agent workspaces (Claude Squad, Conductor, Crystal, Vibe Kanban, Emdash)|Starts several harness sessions on several tasks, each in its own worktree or container; the user reviews and merges.|The human is the scheduler and integrator: ordering, review, rework and conflict resolution stay manual; there is no project-level plan, acceptance check or merge policy.|Plans the DAG, dispatches within semaphores, reviews and gates each task, and merges one at a time, with a steward on conflict. The human steers and reads status.|
|LLM-coordinated swarms (Gas Town, claude-flow, MetaGPT, ChatDev)|A coordinator model assigns roles, passes messages and tracks work state (for example Gas Town's Mayor over a Beads ledger).|Coordination spends tokens (Anthropic measured about 15x chat). The coordinator tends to take over hard work. Specification and verification failures dominate (MAST). Parallel writers drift (Cognition).|Coordination is deterministic code with no model calls: schemas, DAG, semaphores, gates, merges. Frontier models make architecture decisions at boundaries, and parallel writes are serialized at merge.|
|Spec-driven toolkits (GitHub Spec Kit, Kiro, BMAD, OpenSpec)|Produce a spec, then a plan, then tasks in a fixed phase order; an agent implements each phase.|The human drives each phase. Execution ends with one feature's tasks, and the artifacts can drift once the code moves; there is no cross-iteration scheduling or parallel integration.|Takes the intent as the spec, plans the whole road, then runs bounded autonomous iterations. The delivery status maps each intent slug to what satisfies it or what is planned, with a deterministic check for unmapped slugs and stale plan references.|
|Hosted coding agents (Devin, GitHub Copilot coding agent, Codex cloud)|Takes one issue or task, works in a vendor sandbox, and opens a pull request.|One issue per run. The platform sets the model and harness, and the code leaves the machine. Project-level planning and multi-iteration delivery are outside its scope.|Runs locally on configured harnesses and models, across many iterations and tasks, with resumable state on disk and no model or harness name in code.|

The difference is in where the work sits. In the first two categories the human sequences, reviews and merges. In the third a model coordinates with tokens. The factory moves sequencing, review routing, gating and merging into deterministic code, and keeps the human and the frontier model at boundaries: steering, adjudicating and planning.

Its costs are real: it assumes a repository you control, git worktrees and shell-script checks, and it adds moving parts (config layers, artifacts, worktrees) that a single-session harness does not have. Those costs buy scale and resumption, not a better single story.

## Bootstrapping

The factory is built by running itself, launch by launch. An operator session does three things:

- It starts each launch from a pinned last-good build, with the goal "make sure everything in the intent is built, tested and documented".
- It reports friction as steers.
- It promotes each launch.

See [INTENT.md](../INTENT.md) for the binding intent and the rationale behind these choices.
