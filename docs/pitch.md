# Agentic software factory — pitch

A coding harness running a single session typically delivers one story, a few hundred lines of code. The factory is an orchestration layer above such harnesses, aimed at larger deliveries: a whole product or a major refactoring. It runs agents through ACP-compatible harnesses and through the omp RPC adapter. Runs can be steered and observed while they execute. A stopped launch resumes from state on disk, and work already merged is not redone.

![Key actors arranged as a pyramid where altitude is cost per call and width is call volume. From the top: the operator, the frontier architect flow once per iteration, workhorse orchestration agents, and parallel task flows in git worktrees. Artifacts on disk carry direction down and concerns up. A deterministic kernel launches and validates every agent. Agents run on configured harnesses, through ACP via acpx or the omp RPC adapter.](actors.svg)

## The problem

Each row below is a problem that appears when the delivery grows past a story. The historic answer is one of two things: a model spending tokens, or a human spending attention. Neither stays affordable as the delivery grows: the frontier tier costs roughly 40–80x the workhorse tier, and a coordinator model on its own spends about 15x the tokens of a chat.

|Problem as the delivery grows|What has been tried, and where it stops|Factory response|
|---|---|---|
|The task outgrows one context|One long session with a bigger window or a summary. Long contexts degrade — facts in the middle get lost — and every token is paid for at the session's price.|One focused task per session, with a context pack that indexes rather than pastes; compaction at the end of a turn while the cache is hot; workhorse models for defined work.|
|Several tasks must run at once|Orchestrator apps that run one agent session per worktree. The human sequences, reviews and merges, and conflicts surface at merge time.|A DAG under named semaphores; one worktree per task; gates once per tree; merges one at a time; a steward only on conflict.|
|Someone must decide what comes next, in what order|A coordinator model, or a detailed plan up front. Coordinator swarms spend tokens on mechanics and tend to take over hard work; detailed plans go stale and outgrow the code.|A deterministic kernel sequences the work; a frontier architect writes a directional plan and a delivery status once per iteration; a plan checker decides completeness; only boundaries reach the architect.|
|Quality must hold across parallel work|The author reviews its own work, or a reviewer with the same context. Self-preference bias favors the author's output, and more than half of review findings are not useful; the rest can loop.|Fresh-context review; QA owns the tests; gates keyed by tree; bounded rounds with a last call; optional adjudication that merges several reviews; concerns funnel up.|
|The test suite outgrows the merge|Every test before every merge, which queues the merges behind the slowest suite, or the full suite nightly on main, where a failure surfaces a day after the change and waits for a human to triage it.|A fast gate on every tree; QA runs the slow suites its task puts at risk; a tester runs the rest beside the iteration, and what it finds comes back as concerns.|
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
- **Tester**: with fast and slow gates on, runs the slow suites on the goal branch beside the iteration and reports failures as concerns. See [Fast and slow gates](#fast-and-slow-gates).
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
- **Multiple repositories.** See [Multi-repo projects](#multi-repo-projects).

## Multi-repo projects

`.factory/repo.yaml` selects the project layout with `gitBackEnd`: absent, or `git`, means the single repo the config sits in, while `{ name, layout }` names a backend and its repo-relative layout file. Two backends ship:

- **grove.** Task trees are `gw` workspaces cut from the project's preset. The layout is a committed TOML file naming the directories to scan for checkouts and one preset of repos; the kernel renders it into a per-goal grove home, so grove's machine-global config stays inside the goal.
- **repo-xml.** A Google repo XML manifest read directly by the kernel, with the checkouts under the manifest repo's parent. It needs no installed binary, so it is the zero-install path.

The backend owns the layout and how a task tree is made and removed; the kernel keeps branch names, goal-head sync, gates and landing. The primary repo's goal checkout is on `factory/<goal>`, and goal setup creates that same-named ref in every other repo too, recreating one deleted since the last launch, and landing advances it in each changed repo; the primary repo also anchors the goal's artifacts, sessions and records. A task gets one worktree per repo under a combined parent, and its gates run once there. A merge squashes the task branch in every repo it changed into one combined scratch tree, gates that tree, then advances each integration ref in turn; a failed advance rolls back the refs that already moved. A task therefore lands in every repo it changed, or in none. [How to configure each mode](../plugins/software-factory/docs/multirepo/configuring.md).

## Fast and slow gates

Gates run once per tree, but in many projects the full suite is too slow to run before every merge. With `slowFastGate` set, a merge waits only for the fast gate, and a tester agent runs the slow suites beside the iteration.

![Four panels. One launch in steer mode: four task flows in parallel worktrees each end with QA's risk-picked slow suites and the fast gate, then merge into the goal branch one at a time. At launch start the tester takes the goal branch and runs many short slow suites across three gate-semaphore slots, skipping cache hits; two failing suites become concerns, which the PM turns into a fix task while the merges continue. As the test suite grows: running every gate before every merge grows with the suite, the tester run grows with the suites divided by the slots, and the merge wait stays at the fast gate. The three slowFastGate modes: off, steer and separate. The factory's own gates: a fast gate under 5 minutes, named slow suites under 5 minutes each, a QA overlay per suite and a result cache shared across worktrees.](fast-slow.svg)

- **Two kinds of gate.** The fast gate runs on every tree before it merges and stays short. Slow gates are what a project would otherwise run nightly on main. The config names the command that launches each kind; slow gates can also be given as a prompt, instead of a command or beside one.
- **The tester runs beside the iteration.** At the start of each launch, the kernel starts the tester on the goal branch. Task flows keep implementing, reviewing and merging while it runs, and no merge waits for it. If a run is still going when the next launch starts, that launch starts no second run.
- **QA tests by risk.** QA's prompt carries an overlay: from the slow suites, QA runs those its task puts at risk, as far as is feasible within the task.
- **Concerns, by mode.** The tester reports failures as concerns, and `slowFastGate` decides where they go:
  - `off`: no tester and no slow suites; only the per-tree gates run.
  - `steer`: the concerns are steered into the running iteration, and the PM triages them like any steer.
  - `separate`: the kernel pauses the goal and runs a separate goal of up to a configured number of iterations to address the concerns, then resumes the goal. No tester runs on the goal branch meanwhile.
- **Parallel at three levels.** Task flows gate their own trees in their own worktrees, QA's risk-picked suites run inside those worktrees, and the tester's suites run beside them. Gate semaphores cap how many suites share the machine at once.
- **Scales with the suite.** New tests go into named slow suites, so the merge wait stays at the fast gate however large the suite grows. Kept short, the suites spread across the semaphore slots: the tester's run grows with the number of suites divided by the slots, not with their sum.
- **Dogfooded.** The factory's own gates follow the same split:
  - The fast gate covers typecheck, lint, schema checks of every config and a minimum test set, and is re-optimized from time to time to fit in 5 minutes.
  - The other tests sit in named suites of under 5 minutes each, with a QA overlay that says what behavior each suite tests.
  - A maintained test framework caches results by dependency tree and shares the cache between worktrees, so an unchanged tree is not retested.
  - No test asserts the factory's own config or prompt content, and no test does what a lint or schema check can.
  - `slowFastGate` rotates through `off`, `steer` and `separate` between launches, so every mode is exercised, just as harness rotation exercises every harness.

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
| Running every test on every change stops scaling: even large CI budgets cannot regression-test each change on its own, and feedback lags behind check-ins. A test selection learned from history halves the infrastructure cost of testing changes while still reporting over 95% of test failures and over 99.9% of faulty changes. | [Memon et al., *Taming Google-Scale Continuous Testing* (2017)](https://research.google/pubs/taming-google-scale-continuous-testing/); [Machalica et al., *Predictive Test Selection* (2018)](https://arxiv.org/abs/1810.05286) | A fast gate on every tree. QA runs the slow suites its task puts at risk. The tester runs the rest beside the iteration and reports concerns. |

## Related tools

By late 2026 every major harness ships multi-agent features, and a category of orchestrator apps has grown around them. The approaches differ on three questions: who coordinates the agents (a model, a human or code), where the run's state lives, and how often a frontier model is in the loop. The factory's answers are code, disk, and once per iteration. Harnesses stay its execution layer: config assigns one to each role.

![Four contemporary coordination shapes above the factory. Director in one session (omp vibe, Claude Code agent teams, Cursor, Codex): a frontier model coordinates every step. Script written by a model (omp eval): code fans out agents and its state lives in kernel memory. Human-dispatched app (Orca, Paseo, Emdash, agent view, Agents Window, Agent HQ): the human plans, reviews and merges. Model-orchestrated factory (Factory Missions, Gas City, Ralph loops): a frontier orchestrator runs the whole delivery. The factory: a deterministic kernel coordinates at zero tokens, the architect is consulted once per iteration, and workhorse task flows merge one at a time.](coordination.svg)

| Approach and late-2026 examples | What it does | Where it stops | What the factory does instead |
|---|---|---|---|
| **Director in one session**<br>omp vibe mode and `task` subagents; Claude Code subagents, agent teams and `/batch`; Cursor subagents and `/multitask`; Codex multi-agent | The session's model splits the work, spawns workers with fresh contexts, steers them and checks their claims. omp vibe cuts the director down to reading plus five worker tools, with workers on a fast or a good tier. Claude Code agent teams give a lead and its teammates a shared task list and direct messages; `/batch` fans one mechanical change out to 5–30 worktree subagents that each open a PR. | Each spawn, steer and check is a turn of the director model, and each worker pays its own orientation cost: ten parallel subagents use quota about ten times as fast as one session. Agent teammates share one checkout, so files are partitioned by hand. vibe is an interactive TUI mode, and a turn cut by a restart is not resumed. Ordering, merging and checks rest on one model's judgment within one context. | Runs those harnesses as legs and moves coordination into a kernel that makes no model calls. A worktree per task, a DAG under semaphores, gates once per tree and merges one at a time are policy, not judgment. It runs headless and resumes from disk. |
| **Script written by a model**<br>omp eval `agent()`, `wait()`, `workpool()` | The model writes a short Python or JS program that spawns subagents in DAG waves, with schema-checked results, optional worktree isolation and a model per call. Once written, fan-out and fan-in cost no tokens. | The script is improvised for one session and never tested. Its state lives in the eval kernel, which a restart does not restore. Gates, merge order, quota pools and failure routing exist only if the script writes them. | The same principle, coordination in code, but the code is a versioned, tested kernel. The DAG, schemas, gates, merges, quota pools and failure routes are fixed policy, state is on disk, and a stopped launch resumes. |
| **Method and token add-ons**<br>Superpowers, Supercode | Superpowers is a skills methodology: brainstorm a spec, write a plan, then run subagent-driven development with TDD and a review after each task, often for a couple of hours at a time. Supercode is an extension for Claude Code, Codex and Cursor that trims tool output and redundant calls (its vendor claims up to 60% fewer tokens) and curates skills. | They improve how one session works. The coordinator is still that session, the plan lives in its files and conversation, and the savings stop at the session boundary: ordering across tasks, integration, quota pools and resumption are out of scope. | Cuts waste at system level: focused task contexts, an architect pack of links, gate results passed on instead of rerun, concerns filtered before expensive stages, and waste measured per merged task. Add-ons of this kind act inside one agent, so they do not overlap with the kernel. |
| **Human-dispatched apps**<br>Orca, Paseo, T3 Code, Emdash, Paradev, Orchestrator.inc; first-party: Claude Code agent view, Cursor Agents Window, Codex app, GitHub Agent HQ mission control | Launch many CLI-agent sessions, each in its own worktree, locally, over SSH or in the cloud; review diffs, comment and open PRs, often from a phone. Some run scheduled automations, and Orchestrator.inc lets agents answer their own CI failures and review comments. Conductor, an early leader, joined Meta in November 2026 and is winding down. | The human is planner, scheduler, reviewer and integrator; reviewing agent output is the bottleneck these apps are built around. Work is partitioned by hand, conflicts surface at merge, and there is no project-level plan or delivery status. | Plans the DAG, dispatches under semaphores, reviews and gates each task, and merges one at a time, with a steward on conflict. The human writes the intent, steers and reads the delivery status. |
| **Model-orchestrated factories**<br>Factory Missions, Gas City (successor to Gas Town), Ralph loops | Missions plans features and milestones with the user, then an orchestrator model runs a fresh worker per feature and a validation phase per milestone, including computer-use QA; missions run for hours to days. Gas Town had a coordinating Mayor agent, worker agents, a refinery that serializes merges and the Beads work ledger; Gas City splits it into an SDK that runs hundreds of agents. A Ralph loop feeds one prompt to an agent again and again until the work in its plan file is done. | The coordinator is a frontier model that runs for the whole delivery: Factory reports a median mission at 12x the tokens of a normal session. Its own open questions: broad parallelism did worse than serial work with targeted parallelism, the orchestrator sometimes scopes too broadly, and errors accumulate over long plans. Missions works best on an agent-ready repository and runs inside Factory's Droid harness. A Ralph loop has no parallelism, review or merge policy. | The closest relatives, with the same shapes: milestones, fresh workers, serialized merges, a durable ledger. The coordinator differs: deterministic code, with the frontier model consulted once per iteration, at boundaries. Each task gets review, QA and gates, not only a milestone check. Escalation follows rules, and agents run on the harnesses and subscriptions the config assigns. |
| **Hosted coding agents**<br>Codex cloud, GitHub Copilot coding agent, Cursor cloud agents, Devin | Take an issue, work in a vendor sandbox and open a PR; dashboards assign many at once. | One issue per run. The platform picks models and harness, code leaves the machine, and planning across issues stays with the human. | Runs locally on configured harnesses and models, across many tasks and iterations, with resumable state on disk. |
| **Spec-driven toolkits**<br>GitHub Spec Kit, Kiro, OpenSpec, BMAD | Spec, then plan, then tasks, in fixed phases; an agent implements each phase. | The human drives each phase, scope is one feature, and artifacts can drift as the code moves. | Takes the intent as the spec, plans the whole road and runs bounded autonomous iterations. The delivery status maps each intent slug, with a deterministic check for unmapped slugs and stale plan references. |

Sources: [omp vibe mode](https://github.com/can1357/oh-my-pi), [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams), [Factory Missions](https://factory.com/news/missions), [Gas Town](https://yegge.ai/gastown), [Superpowers](https://github.com/obra/superpowers), [Supercode](https://supercode.sh/en/how-it-works/token-optimization), [orchestrator apps compared, November 2026](https://openalternative.co/blog/best-ai-coding-agent-orchestrators).

The differences compound over a long delivery, where nights, crashes and quota stops happen:

![Schematic three-day timeline with one crash on day 2. Director in one session: the frontier model is active whenever the session works, the session waits for the next directive overnight, and turns cut by the crash are not resumed. Human-dispatched app: agents wait for review overnight and the human restarts them after the crash. Model-orchestrated factory: the orchestrator model runs day and night and the human asks it to recover. This factory: the kernel coordinates at zero tokens, the architect runs once per iteration, task flows continue overnight, and the next launch resumes from disk.](long-delivery.svg)

**Where the alternatives are better.** A single story or an exploratory change is faster in one harness session, with or without a director. A human-dispatched app gives closer control over each diff and a review surface on a phone. Hosted agents need no local setup. The factory assumes a repository you control, git worktrees and shell-script gates, and it adds config layers and artifacts. Those costs pay off on deliveries that span many tasks, launches and quota windows.

## Bootstrapping

The factory is built by running itself, launch by launch. An operator session does three things:

- It starts each launch from a pinned last-good build, with the goal "make sure everything in the intent is built, tested and documented".
- It reports friction as steers.
- It promotes each launch.

See [INTENT.md](../INTENT.md) for the binding intent and the rationale behind these choices.
