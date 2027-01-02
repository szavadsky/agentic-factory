# Agentic software factory — pitch

A coding harness running a single session typically delivers one story, a few hundred lines of code. The factory is an orchestration layer above such harnesses, aimed at larger deliveries: a whole product or a major refactoring. It runs agents through any ACP-compatible harness. Runs can be steered and observed while they execute. A stopped launch resumes from state on disk, and work already merged is not redone.

![Key actors arranged as a pyramid where altitude is cost per call and width is call volume. From the top: the operator, the frontier architect flow once per iteration, the tech lead on the escalation tier, workhorse orchestration agents, and parallel task flows in git worktrees. Artifacts on disk carry direction down and concerns up: the architect sets the direction, and orchestration agents and tasks settle what they can within it. A deterministic kernel launches and validates every agent. Agents run on configured harnesses, all through ACP via acpx.](actors.svg)

## The problem

Each row below is a problem that appears when the delivery grows past a story. The historic answer is one of two things: a model spending tokens, or a human spending attention. Neither stays affordable as the delivery grows: the frontier tier costs roughly 40–80x the workhorse tier, and a coordinator model on its own spends about 15x the tokens of a chat.

|Problem as the delivery grows|What has been tried, and where it stops|Factory response|
|---|---|---|
|The task outgrows one context|One long session with a bigger window or a summary. Long contexts degrade — facts in the middle get lost — and every token is paid for at the session's price.|One focused task per session, with a context pack that indexes rather than pastes; compaction at the end of a turn while the cache is hot; workhorse models for defined work.|
|Several tasks must run at once|Orchestrator apps that run one agent session per worktree. The human sequences, reviews and merges, and conflicts surface at merge time.|A DAG under named semaphores; one worktree per task; gates once per tree; merges one at a time; a steward only on conflict.|
|Someone must decide what comes next, in what order|A coordinator model, or a detailed plan up front. Coordinator swarms spend tokens on mechanics and tend to take over hard work; detailed plans go stale and outgrow the code.|A deterministic kernel sequences the work. A frontier architect sets the technical direction once per iteration and outlines the execution (milestones, pieces of work, known issues, the solution space), not a task list. The PM turns the outline into tasks. The tech lead keeps them on course while they run; only what goes beyond the design reaches the architect, between iterations.|
|Quality must hold across parallel work|The author reviews its own work, or a reviewer with the same context. Self-preference bias favors the author's output, and more than half of review findings are not useful; the rest can loop.|Fresh-context review that judges the result in its surroundings; QA owns the tests; gates keyed by tree; bounded rounds with a last call; optional adjudication that merges several reviews; concerns funnel up.|
|The test suite outgrows the merge|Every test before every merge, which queues the merges behind the slowest suite, or the full suite nightly on main, where a failure surfaces a day after the change and waits for a human to triage it.|A fast gate on every tree; QA runs the slow suites its task puts at risk; a tester runs the rest beside the iteration, and what it finds comes back as concerns.|
|The work spans launches, days or quota windows|A script that restarts from scratch, or a human who re-plans after every stop. Work already merged is repeated or lost.|State on disk; resume after an interrupt, relaunch at a boundary; drain on a bound; kept branches; idempotent recovery.|
|The bill|Cheap models everywhere and lose on hard work, or frontier models everywhere at 40–80x.|Tiers bound to roles; the stronger implementer tier only for the tech lead's few looks, tasks flagged complex and steps that keep failing; frontier attention at boundaries; waste measured per merged task.|

**Scale.** These rows map onto the goal sizes: trivial (one launch), task (one flow), epic (an architect plus a task DAG), saga (subarchitects per epic). The front agent picks the smallest rung, so structure is paid for only when the delivery needs it.

**Economy.** Two numbers shape the design: the 40–80x frontier gap and the ~15x cost of model coordination. So coordination is code and costs zero tokens, frontier work is rare and happens at boundaries, and waste is measured. Broken CI/CD, over-reaching reviews and unfocused tasks can waste more than half of the tokens spent, which is more than any choice of model saves.

![A log-scale chart of relative cost per unit of work by tier, with who runs there and how often. The kernel costs nothing and runs every step. The front agent and context preparation use simple models (0.1–1x). Implementer, QA, reviewer, PM, steward and infra agent use workhorse models (about 2x) and make most calls. The tech lead, and tasks flagged complex or failing repeatedly, use the escalation tier (about 20x), the tech lead a handful of times per iteration. The architect, at the frontier (about 50x), is consulted at iteration boundaries only. Below: the sources of waste and the token-saving mechanisms.](economics.svg)

Context is kept small in four ways:
- The architect's context pack is an index of links, not pasted content.
- A session is compacted at the end of its turn, while the prompt cache is still valid.
- Gates run once per tree.
- The gate result goes to the agents that follow.

## Actors

- **Kernel**: a deterministic script, not a model. It launches agents through harnesses and validates their artifacts against schemas. It dispatches the task DAG under named semaphores, owns git, worktrees and merges, and runs the gates. Its state is on disk.
- **Front agent**: a cheap model. It classifies the goal as trivial, task or bigger, implements trivial goals itself, and prepares the context pack.
- **Architect flow**: frontier tier, consulted once per iteration, after cheap agents prepare its context. The architect evaluates the repo against the intent. It is a principal engineer, not a task master: it owns the technical direction, outlines the execution and makes the final call on problem solving. In a saga, subarchitects own the epics. See [The architect flow and the orchestration agents](#the-architect-flow-and-the-orchestration-agents).
- **PM**: the task master. It turns the plan into focused task files, a DAG and dispatch sets, and adds nothing technical of its own: what the plan leaves open stays open for the implementer. It also repairs artifacts the kernel cannot read and triages steers.
- **Task flows**: one git worktree per task. A task carries the text of the plan passages and concerns it came from, copied in when it is created, and on each turn fresh facts: what it builds on, who waits for it, what runs beside it. So the implementer knows why the task exists and how it fits, and can choose the solution that serves the whole. A task achieves its goal within the architect's solution space and fixes the concerns reasonable in its scope. The implementer delivers the change plus a test. QA owns the tests: it writes, merges and removes them, keeping only those that protect behavior somebody relies on, and sends back only wrong behavior. The reviewer judges the result together with the code it meets and the tasks that build on it, without narrowing the scope. Done-when is prescriptive where a boundary must hold. For optimization or exploration it is broad: done is what was tried and what limits further gain. Gates run once per tree, and tasks merge into the goal branch one at a time as they pass. Workhorse models handle this volume; the stronger escalation alias takes only steps that keep failing and tasks flagged complex, by the architect or, on evidence from the run, by the tech lead. The steps of each task type are configured; see [Task types and flows](#task-types-and-flows) and [Alternative models and escalation](#alternative-models-and-escalation).
- **Tech lead, steward, infra agent**: the gatekeepers.
  - The tech lead is the technical tier below the architect, on an alias of its own. It steers the running work within the architect's direction and calls the architect only when something goes beyond the design. See [The tech lead](#the-tech-lead).
  - The steward runs only on a merge conflict or a red goal branch.
  - The infra agent supplies the gate commands. When a check fails, it decides whether the cause is infra or the code is really red.
- **Tester**: with fast and slow gates on, runs the slow suites on the goal branch beside the iteration and reports failures as concerns. See [Fast and slow gates](#fast-and-slow-gates).
- **Harness layer**: agents run on the harnesses the config assigns. See [Harness and model configuration](#harness-and-model-configuration).

## Concerns and remarkables

![Two funnels. Every outcome carries two lists. Concerns need a decision and rise through implementer and QA, reviewer, PM, tech lead, architect and owner; each stage settles what is within its reach and passes up the rest, and dismissing is a normal result. Remarkables need no decision: the tech lead reads those of the tasks that ended since its last look, and the PM condenses them into the iteration summary. Both end in a history of what was raised, who decided, why and what came of it. In one self-build run of 114 tasks, 201 concerns became 30 follow-up tasks.](funnels.svg)

Every step delivers one outcome file, `outcome/<step>.yaml`, which the kernel validates against the step's schema. Besides what was achieved, a task's outcome carries two lists:

- **Concerns**: claims that somebody above has to decide or act on, such as a risk, technical debt or a doubt about the plan. "Are the 120 seconds kept for retries still right?"
- **Remarkables**: facts the next stage should know because they differ from the plan or add to it. Nobody has to decide anything. "The plan proposed a JSON file, I used SQLite; nothing else builds on it."

**Concerns go up** in a fixed order: implementer → reviewer → PM → tech lead → architect → owner. A concern is a claim, not an order: each stage asks whether it is real, material and worth acting on, settles what lies within its reach and passes up the rest. Dismissing it is a normal result.

- Inside the task flow, what is small and in scope is fixed, and the reviewer dismisses what is not real or not material.
- The PM settles what needs no technical judgement: a concern that is outdated, a trifle, or belongs to a pending task. It files a task itself only for a simple upscope, the part of a task beyond its scope that is left for a follow-up.
- The tech lead decides everything within the design: a new task, part of an open one, or a dismissal.
- The architect gets what changes its direction or goes beyond the design, and work the goal can do without, which it may defer.
- The owner gets only what nobody else can decide or provide, once, with what the factory does meanwhile.

Most concerns stop early, so the expensive stages see few: in one self-build run of 114 tasks, 201 concerns were raised and 30 became follow-up tasks. Decisions do not wait for the end of an iteration: a concern that blocks other work gets a quick one, and one that stops all progress holds new development tasks.

Review findings on the task's own work are settled inside the flow the same way, since Anthropic's ship review process and other review studies report that more than half of them are not useful. By default the author applies a finding only if it is a net gain and in scope, and otherwise says why not. In validate-review mode, selected by config, several reviews may run and a separate adjudicator merges their findings first; the kernel skips it when no review reports any.

**Remarkables need no decision.** The tech lead reads those of the tasks that ended since its last look, because they may change what open tasks build on. The PM condenses them into a few lines of the iteration summary.

**Both end in a history** that the kernel writes: what was raised, how often and by whom, who decided and why, and what came of it. The same concern raised again is one concern with a count, and its decision stands unless there is new evidence. The tech lead and the architect flow look a topic up when it comes back, and the owner can override a decision on the dashboard.

## Task types and flows

![Three panels. A task file names the type poc; the process config maps the type to its flow, group and useWhen line; each step of the flow names a prompt and an alias; the run config maps each alias to a harness, model and effort. The nine shipped types with their steps and results: development, computer-use, noqa and trivial merge; spike, fact-finder, poc and analysis end in findings, a report or a product outside git; promote is an operator barrier. One iteration's DAG that mixes fact-finder, PoC, development, docs, computer-use and promote tasks.](flows.svg)

Work in a large delivery is not uniform. A docs fix needs no QA, a dashboard change needs someone to exercise the running product, and an open design question needs evidence rather than a merge. A single fixed pipeline either spends QA and review turns where they add nothing or under-checks the risky work. A coordinator model that improvises the sequence for each task pays frontier tokens for that decision every time.

A task file names a **type**, and the process config maps the type to a **flow**: a bounded sequence of steps. Each step names the prompt it renders, which is the role, and the alias it runs on, which is the model choice, so the same prompt can run on another alias without declaring a new role. A step also carries its change-request bound, the alternates and escalation it may use, the semaphores it holds, and how a follow-up turn continues: in the same session, fresh, or on another model. The kernel knows only two kinds of task: development, a change that merges, and spike, findings that never merge. Everything else, including which roles exist, is configuration. A new role is a new prompt template; only a new output schema needs a kernel change.

Each type carries a one-line `useWhen` that is rendered into the architect, PM and tech lead prompts. Planners therefore choose among the types the config actually defines. A project that adds a type, for example a TDD flow (interface and test author, then implementer, then review) or a flow with a security review step, makes it available to the planners on the next render.

The shipped types:

| Type | Flow | Result |
|---|---|---|
| `development` | implement → gates → QA → review | merges |
| `computer-use` | implement → gates → browser QA → QA → review | merges |
| `noqa` | implement → gates → review | merges; docs-only work |
| `trivial` | implement → gates | merges |
| `spike` | research → review | findings; never merges |
| `fact-finder` | research | a finding, which may live outside git |
| `poc` | implement → review | a product that may live outside git; never merges |
| `analysis` | research → review | a report, or a merge if it committed |
| `promote` | none | an operator barrier: the launch drains and stops for a build promotion |

Every loop in a flow is bounded. Each step that can request changes has its own budget, and its last round is a last call (ship with the concerns recorded, or park) rather than another round. A merge conflict or a red gate goes at once to its repair step inside the task; for conflicts that is the steward in the shipped config.

**Research and PoC tasks.** The architect plans risk and uncertainty first. A direction that cannot be settled from what is known becomes a knowledge task instead of a guess: a fact-finder for documented behavior or library research, a spike for a question only evidence answers, an analysis for a tradeoff, a PoC to try an approach without production intent. Spikes, fact-finders and analyses run on a separate `researcher` alias, so research can go to a harness and model suited to search and subagents while implementers stay on focused workhorse models. `nogit` types keep throwaway code and notes off the goal branch. The architect can chain the outcome without another consult. For example, PoCs of approaches A, B and C run, then a task implements the best of them or a synthesis. The architect hears back only if a stated condition holds ("Z does not work"). Other findings reach the next architect consult, and intent slugs that depend on them stay TBD in the plan until the architect decides them. These types are configuration like any other: a project can split research into library, codebase and web research, or remove a type it does not use.

**Types coexist.** One iteration's DAG mixes types, and each task runs its own flow in its own worktree. A development task that depends on a PoC starts after the PoC finishes, while unrelated work proceeds. Development tasks merge one at a time. When the goal branch is red, development dispatch waits for the CI/CD repair, while spikes, fact-finders and PoCs keep running because they do not need a green tree. The tech lead can issue any configured type while the iteration runs.

## The architect flow and the orchestration agents

![Two panels. Above, the architect flow by launch reason. An initial consult runs context preparation, code and delivery reviews where code exists, the architect, a plan review, an architect return only on technical concerns, and the PM. A later full consult starts with the tech lead's plan check. A brief consult runs only the architect, on its compacted session, and the PM. Below, one iteration: the PM turns the plan into tasks, task flows run and merge one at a time, and the tech lead's execution review takes events from the tasks and returns an altered queue, sending questions to the architect once nothing else can start. When no task is left, the PM decides parks and the tech lead checks the plan, adding follow-ups or ending the iteration at a boundary.](iteration.svg)

The frontier consult is the most expensive call in a run and the one whose mistakes spread furthest: a wrong plan turns into tens of wrong tasks. Four things keep its cost down and its output checked. Cheap agents prepare its context. A review in a fresh context reads the plan before any task is derived. The tech lead settles, within the architect's direction, what would otherwise pull the architect back in the middle of an iteration. What does need the architect is collected and asked at once.

**The plan** gives each milestone a demoable done, the direction, known issues, the solution space and an outline of the work: the pieces, why each is needed, what builds on it, and guidance where the way is not obvious. How the outline divides the work is a proposal, not a task list; a task bullet appears only where that division matters. The plan mentions every intent slug, and the section it stands in is its delivery status: done, planned or still open (TBD). A slug may be traced through a foundation that says what it enables.

**Principal engineer, not task master.** The factory's own self-builds showed the cost of the opposite. 97% of tasks came from architect plan bullets, and every plan check escalated. Local debt became architect-written tasks, and a done-when that did not follow from its task parked green work until the architect restated it. Instead, the architect owns the direction: design, flow, demarcation, known issues, the solution space and system-wide problems. Follow-ups, splits and local debt are settled below it. It may set a limit on a task where it is really required, saying why. Plan review may challenge it, and the task or the PM treats it as soft when a better solution exists within the goal. The architect is principal, not gospel: its mistakes must not create expensive loops of park, restate and re-emit.

**The architect flow is configuration.** `architecture.flows` selects the consult's steps by launch reason: initial, concerns, iteration done, steer, relaunch or brief consult. In the shipped config, a full consult runs a code review and a delivery review, then the architect, a plan review and the PM; the code review is skipped when nothing has landed since the last one, and every full consult after the first begins with the tech lead's plan check. A brief consult runs only the architect, on its compacted session, and the PM. Plan review runs one fresh, read-only turn per configured reviewer alias. It is advisory, and the architect returns to it only when it raises technical concerns. Any step id other than the built-in ones runs one agent turn with its own prompt and alias, so a project can add a security architect, a design review or a previous-run assessment without a kernel change. `parity` alternates two step lists between even and odd iterations, for example to run a costly review on every other consult. In a saga, `hierarchy.depth: 2` adds a subarchitect consult per active epic, and any question of the tech lead opens the full flow. Calibration presets (`autonomous`, `principal`, `detailed`) set what the architect decides alone and what blocks on the user.

**Orchestration agents.** Three roles take work that would otherwise reach the architect or a human. The PM and the steward run on workhorse models; the [tech lead](#the-tech-lead), on a stronger one, is described below.

- **PM.** Turns the plan into task files, a DAG and dispatch sets, and repairs artifacts the kernel cannot read. It makes no technical call and follows the architect's direction rather than second-guessing it, so there is no PM–architect disagreement to settle. It handles the formal part of the [concerns funnel](#concerns-and-remarkables) and triages steers. When dispatch stalls, it decides what becomes of each parked task (one that could not merge, its branch kept) where that takes no technical call: amend, split, replace or cancel. The PM stage is a step list as well (`pm.steps`), so a project can add a turn before or after task derivation. An unusable PM turn gets a fresh retry on the same alias; after two failed turns it climbs to the PM alias's `escalateTo` alias, which may stop with one question for the architect.
- **Steward.** Conflicts are normal when tasks run in parallel. A conflicting merge goes at once to a resolve step inside the task: merge the goal head into the task branch, resolve, rerun the checks, merge again. A resolution that changed files beyond the conflict goes through QA and review. A red goal branch starts the configured CI/CD pipeline at once, with a developer or the steward. A flow that stays stuck goes to its configured step, and only what is escalated through the funnel reaches the architect, with pointers to the branch and worktree.

### The tech lead

![Execution review. Events since the tech lead's last look add up to a score; at 20 it looks. It alters only tasks that have not started. An example queue before and after: one task moved ahead, one split in two, a review added, two put on hold with a question and their dependent waiting, one cancelled. When nothing else can start, the architect gets all questions at once in a brief consult, answers one and defers the other.](execution-review.svg)

The tech lead sits between the architect and the PM and keeps the execution of the plan on course. Within the architect's direction it decides what is worth doing and when, how work is split into tasks and whether a concern is worth acting on; it changes no direction, plan or code. It runs on an alias of its own, by default the escalation alias, about ten times the workhorse cost per unit of work, so it is called rarely: a handful of times per iteration. It has two jobs.

- **Execution review**, beside the running tasks. Each event since its last look adds its weight: a task that ended 1, a failed or parked one 4, an upscope or a concern 2, the last task of a milestone 5. At a score of 20 it looks at what landed and failed, with its remarkables and concerns, and at what is open, and asks whether this course ends in a solid result, with what matters first. It then alters the tasks that have not started (order, split, type, tier, dependencies), adds, holds or cancels tasks, and gives each decision a one-line reason. What blocks other work, or is all that is left, calls it at once. Running work goes on, but until it has decided no other task starts (CI/CD repairs excepted). Weights and threshold are process config.
- **On hold.** A task that waits on an architect decision, goes beyond the design (a new layer, a security concept, a changed contract between parts) or is work the goal can do without is put on hold with its question, and what depends on it waits too; the tech lead may propose to defer it.
- **Calling the architect.** Questions collect while other work goes on; when nothing else can start, the architect gets them all at once. For one or a few it is a **brief consult**: in its compacted session it settles what it was asked and edits the plan where that changes it, and the PM carries it on. When concerns put the plan itself in question, and at a second call since the last full consult, the full architect flow runs. Either way the architect plans, **defers** or drops each task on hold. A deferred task holds nothing, is listed with its reason, and the closing report names it, so a later goal can take it up.
- **Plan check**, before every full consult and at the natural end of an iteration. It compares the plan with the repo, reading recorded gate results rather than rerunning gates. At the natural end, when the plan can still progress, it sends tasks back to execution, up to `planCheckRounds` rounds (default 2), so the frontier model is not consulted for the last few fixes of a plan it has already settled.

## Configuration layers and prompts

![Two panels. The repo, process and run layers side by side, each with its file, owner and contents; the process layer names the alias reviewer, and only the run layer maps it to a harness and model. Rendering one prompt: each file is looked up in the run prompt directory, .factory/prompts, the process prompt directory and the shipped prompts, and the first hit wins; LiquidJS renders the template in strict mode with values taken from config and schemas.](config.svg)

With everything in one config file, a model swap, a new gate and a flow change all edit the same file, and a team cannot share one process while each operator runs different subscriptions. Prompts copied between roles drift: one copy of a rule is fixed and the others are not.

**Three layers, one concern each.**

| Layer | File | Owned by | Holds |
|---|---|---|---|
| Repo | `.factory/repo.yaml`, tracked | the project | base branch, layout, setup, gates and their report formats, gate semaphores, coding rules, commit template |
| Process | `config/process.yaml`, overridden key by key by `.factory/process.yaml` | the process designer; the package ships a default | task types, flows, the architecture flow, PM steps, hierarchy, execution review weights, calibration presets, step semaphores; aliases only, never models |
| Run | `.factory/run.yaml` or `--run-config`, local | the operator and the machine | aliases mapped to harness, model, effort and subscription; fallbacks and `escalateTo`; harness bindings; overall, harness and subscription semaphores; limits, quota, prices, paths, sandbox |

Aliases are the only link between the process and run layers. Model and harness names therefore appear only in the local run config, never in code, tests or tracked config. Two machines with different subscriptions run the same tracked process, and trying another model is a run-config edit; `extends` lets a variant state only what it changes. Each layer is schema-validated on load. `factory validate` checks the three together for consistency, for example that every alias a flow names exists and that semaphore declarations agree, and pre-flight probes every harness leg before a turn uses it.

**Prompt templates.** Every prompt the kernel sends is a LiquidJS template, including the follow-ups: resume, reminder, repair, last call and rescue. Shared rules (the scope rule, calibration, the outcome contract, the code standard) are partials that each role includes rather than copies. Values owned by the config or the kernel schemas, such as task types and their `useWhen`, tiers, gate commands and task-file fields, are rendered into the prompt, not retyped, so a prompt cannot describe a type or field that does not exist. Templates render in strict mode, where an unknown variable is an error rather than an empty string.

**Overlays.** Templates resolve per file, most specific first: the run config's `promptsDir`, the repo's `.factory/prompts/`, the process config's `promptsDir`, then the shipped `prompts/`. A project can override one template, say the reviewer's, without forking the rest. The repo's `codingRules` replaces the shipped clean-code partial, and the selected calibration preset appends its criteria. `factory prompts --dry-run` renders every prompt the loaded config names, so the effect of a shadow or a config change can be read before a launch. The lint gate fails a fragment that no template reaches and a paragraph duplicated across fragments.

## Harness and model configuration

![Roles bind to aliases. Config maps aliases to harness legs, every harness reached through ACP via acpx and set apart by its harness profile. Legs draw on subscription pools, and the kernel routes alternates, fallbacks and escalation around exhausted pools. The tech lead's alias defaults to the escalation alias.](harness.svg)

- **ACP is the access layer.** Every harness is reached through the Agent Client Protocol, with acpx as the headless client (persistent sessions, embeddable runtime). Claude Code and Codex are reached through their ACP adapters. There is no custom adapter; one would need measured evidence that ACP loses something needed.
- **A harness is a profile.** What sets a harness apart is one YAML file: the agent command, its effort option, how it reports a compaction, its own model roles and its own config files. The repo and the run config overlay it. Adding a harness is adding one file, with no code change.
- **Generic where ACP stops.** ACP reports a compaction but cannot request one, so the factory sends `/compact` and counts it only on evidence: the compaction event, the harness's own words, or a smaller context on the next turn. Mid-turn steering, used for the silence probe and the operator's steer, goes through acpx for every harness that accepts it.
- **Roles reference aliases, not models.** The run config maps each alias to harness legs and subscriptions; see [Configuration layers and prompts](#configuration-layers-and-prompts). Pre-flight checks probe every leg (binary, effort, auth, model role) before it is used.
- **Tested by rotation.** The operator rotates harnesses across launches: omp, OpenCode, Codex, pi, Claude Code, agy and Command Code. Harness-specific assumptions therefore get exercised and caught.
- **Session portability.** A session resumes within its harness. Across harnesses, a session can move only in some directions; when it cannot, the agent starts from the context pack.

### Alternative models and escalation

Retrying a failed turn on the same model tends to repeat the failure, a reviewer on the author's model favors the author's output, and the escalation tier costs about ten times the workhorse tier per unit of work. The kernel therefore routes each turn explicitly. The alias a step's turn runs on is chosen most specific first:

1. **Task tier.** When planning, the architect can mark a task complex, and the task's producing steps then run on the named implementer-tier alias. Complex is not large: a large scope is split into several tasks instead. The architect can also set the tier at a later consult, for a task whose last round failed differently from its first. The tech lead can raise the tier of a task that has not started, on evidence from the run, and can give routine work a lighter one.
2. **Different-model follow-up.** A step can run its fix turns or later review rounds on a named alias, and can carry its compacted session along where the harness pair allows it.
3. **Step escalation.** `escalation: { afterLaunches: N, alias }` on any step (implementer, QA, reviewer, adjudicator) moves the step's following turns to a stronger alias once the step has been launched N times for the task. The kernel counts launches from its records, so the rule is deterministic and survives restarts.
4. **Alternates.** After a failed launch (no outcome after the reminders, a declared failure, or fix rounds exhausted on red gates), the next attempt runs on the step's next alternate rather than on the model that just failed.
5. **The step's alias.**

Within the chosen alias, fallbacks handle infrastructure: a quota stop, a crash or a provider refusal moves the turn to the next leg, in the same worktree. Alias order applies to a step's first turn and after a leg fails: a step's next turn otherwise starts on the leg that holds its session, so a fallback does not cost the step its context. Quota is a state of the subscription pool. It is latched until the provider's stated reset, or for a configured interval, and is shared across aliases, launches and goals on the machine, so no other turn calls a pool that is known to be exhausted. The architect alias falls back only within its own subscription, so a quota stop never hands the plan to a workhorse model. Different steps of one flow can sit on different models, which is how review runs on a model other than the author's.

## Goal sizes

![The front agent routes the goal into one of four columns. Trivial: the front agent implements it. Task: one task flow. Epic: architect, PM, and a DAG of tasks the tech lead steers. Saga: a top architect, subarchitects, and a PM and tech lead per epic, all merging into one goal branch.](scaling.svg)

- **Four goal sizes.** The front agent picks the size.
  - A trivial goal costs one cheap launch.
  - A standalone task never reaches the architect. If the task turns out to be out of scope, it is upscoped.
  - An epic gets one architect consult per iteration.
  - A saga is split into epics owned by subarchitects, at most two levels deep. Subarchitects report bottom-up and receive direction top-down.
- **No fixed size limit.** A goal may span many epics and tens of tasks per iteration, across as many resumable iterations as it needs. The architect plans the road to completion with risk and uncertainty first. Details that cannot be settled yet wait for a spike; unblocked work proceeds meanwhile.
- **Parallelism is limited only by the DAG and semaphores.** See [Parallelism and semaphores](#parallelism-and-semaphores).
- **Integration.** Tasks merge one at a time as they pass. Before every turn or check, the goal branch is merged into the task branch. A red CI/CD on the goal branch is repaired before other work is dispatched.
- **Multiple repositories.** See [Multi-repo projects](#multi-repo-projects).

## Parallelism and semaphores

![Two panels. One admission in four steps: ready work is ordered with CI/CD repair first, started tasks before new ones, then in the order set by the plan or the tech lead; the step's alias is picked from task tier, different-model follow-up, step escalation, alternate and the step's own alias, most specific first; the alias's legs are walked, skipping a quota-latched pool and a full pool semaphore; the first leg with every semaphore free is admitted. Below, named semaphores declared by the run, process and repo layers, with their taken and free counts.](dispatch.svg)

Parallel agents compete for limits of different kinds: a subscription that allows one or two concurrent sessions, a harness's process count, the machine's cores, and test resources that cannot be shared, such as a single test database, a fixed port or a browser. One "at most N agents" cap either runs into quota errors and flaky tests, or leaves capacity idle when only one resource is the bottleneck.

Concurrency is expressed as named counting semaphores, `{ name, max }`, each declared by the layer that owns the resource:

- **Run layer**: an overall cap on agent turns, per-harness caps, and one per subscription pool. Every subscription gets a semaphore automatically, with max 1 unless it is declared.
- **Repo layer**: gates and test resources. An integration suite that needs an exclusive database declares max 1. Per-worktree scratch directories in a gate's `env` keep other suites apart without a lock.
- **Process layer**: flow steps or agent kinds, for example at most one browser QA at a time.

Names are global, so a step can reference a resource the repo declares. A turn takes one count from each name it references, once, however many ways it references it.

**Dispatch.** The DAG decides what may run in parallel. A task on hold or deferred is not ready, and while an execution review is due no new task starts, CI/CD repairs excepted. Ready work is ordered: CI/CD repair first, then merge-side work, then started tasks with those deeper in their flow first. The rest follow the order the plan or the tech lead set; among equals, tasks of an already started epic go first, then those that unblock the most dependents. Finishing started work before opening new worktrees keeps open trees and conflicts down, because task branches are cut from the tip of the goal branch and a later branch then already contains the finished work. For each action the kernel picks the alias as described in [Alternative models and escalation](#alternative-models-and-escalation), walks that alias's legs in order, and admits the first leg whose semaphores all have a free count. A turn whose primary subscription is saturated can therefore start on a fallback leg that draws on another pool instead of waiting. A turn that resumes a session starts on the leg holding it and waits for that leg's semaphores; the other legs follow in alias order only after it fails.

**Test resources.** Gates in different worktrees run in parallel unless they name a semaphore. A gate holds its semaphores for the whole command, and a gate that holds one receives `FACTORY_GATE_CPUS`, the host's cores divided by the largest max it holds, to size its test runner. Merges land one at a time. Because kernel, git and gate work happen between agent turns, more tasks can be in flight than there are turn slots.

## Multi-repo projects

`.factory/repo.yaml` selects the project layout with `gitBackEnd`: absent, or `git`, means the single repo the config sits in, while `{ name, layout }` names a registered backend and its repo-relative layout file. The shipped backend:

- **repo-xml.** A Google repo XML manifest read directly by the kernel, with the checkouts under a workspace root (plain or git-folder) or the manifest repo's parent. It needs no installed binary, so it is the zero-install path.

The backend owns the layout and how a task tree is made and removed; the kernel keeps branch names, goal-head sync, gates and landing. The primary repo's goal checkout is on `factory/<goal>`, and goal setup creates that same-named ref in every other repo too, recreating one deleted since the last launch, and landing advances it in each changed repo; the goal's artifacts, sessions and records live under the worktree root, outside every checkout. A task gets one worktree per repo under a combined parent, mirrored to each repo's workspace-relative path, and its gates run once there. A merge squashes the task branch in every repo it changed into one combined scratch tree, gates that tree, then advances each integration ref in turn; a failed advance rolls back the refs that already moved. A task therefore lands in every repo it changed, or in none. [How to configure each mode](../plugins/software-factory/docs/multirepo/configuring.md).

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
  - `slowFastGate` is `steer` on every launch, so concerns from the slow tier are steered into the running iteration.

## Resumption and failure handling

![A launch timeline with interruptions, resumes, a drain and a relaunch. Below it: the state kept on disk, and a failure escalation sequence that assigns each failure to the cheapest actor able to settle it.](resilience.svg)

- **Idempotent state.** Kernel records (journal, attempts, usage, session handles) are kept apart from the artifacts agents read and write (plan, task files, outcomes, concern history, mailbox). There are two kinds of restart:
  - A launch after a crash, quota loss or reboot is a **resume**. Agents that stopped mid-flight restart in their worktrees with a resume prompt, and no architect is consulted.
  - A launch on a goal that stopped at a boundary is a **relaunch**. The architect first reviews debt and gaps, then plans.
- **Launch bounds.** Time, budget, subscription use, architect iterations and plan check rounds are launch bounds. When a bound is reached or the stop file appears, the factory drains: nothing new is dispatched, and work in flight finishes. A launch can be limited to one iteration for review, or run several iterations unattended.
- **Failure escalation.** Failures do not loop; each kind goes to a specific actor:
  - A turn with no usage and no output is a glitch. It is retried or failed over and does not count against the task.
  - Quota exhaustion is tracked per subscription pool and handled by the configured fallback.
  - Infra failures go to the infra agent, which fixes the cause or prescribes handling.
  - A red gate gets a repair step; what stays red, QA judges as the task's fault or pre-existing.
  - Conflicts go to the steward. What stays unresolved becomes a concern in the [funnel](#concerns-and-remarkables), and only what the owner alone can decide reaches a human.
- **Delivery reminders.** An agent that ends its turn without its deliverable is asked again, once by default. Parks are agentic decisions, not turn counters, and a kept branch waits for an explicit one: amend, replace, cancel, or integrate as it is.

## Other project types

The kernel requires nothing specific to software. A check is a shell script, judged by its exit code and log. Task types, flows, agents and prompts come from config (see [Task types and flows](#task-types-and-flows)). The same kernel supports:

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
- **Delivery status.** The plan mentions every intent slug, and the section it stands in says whether it is done (and what shows it), planned, or TBD (and why). The HTML dashboard shows this with the concerns, costs, turns and friction.
- **Metrics**: relative cost, tokens and wall time per merged task, and the share of wasted turns. Wasted turns are investigated by spikes, and their root causes are fixed.

## Related research

| Finding | Source | Design response |
|---|---|---|
| Multi-agent systems use about 15x the tokens of chat. | [Anthropic, multi-agent research system (2025)](https://www.anthropic.com/research/multi-agent-research-system) | Coordination is deterministic code and uses no tokens. Orchestration agents launch after cheap context preparation. |
| Multi-agent failures cluster in specification and system design, inter-agent misalignment, and task verification. | [Cemri et al., *Why Do Multi-Agent LLM Systems Fail?* (2025)](https://arxiv.org/abs/2503.13657) | Intent slugs with a delivery status. Kernel-validated schemas and single-source prompt templates. Tree-keyed gates, QA, review and a tech lead. Bounded loops. |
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
| **Spec-driven toolkits**<br>GitHub Spec Kit, Kiro, OpenSpec, BMAD | Spec, then plan, then tasks, in fixed phases; an agent implements each phase. | The human drives each phase, scope is one feature, and artifacts can drift as the code moves. | Takes the intent as the spec, plans the whole road and runs bounded autonomous iterations. The delivery status maps each intent slug, with a deterministic check that the plan mentions every one. |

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
