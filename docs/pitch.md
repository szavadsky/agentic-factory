# Agentic software factory — pitch

A coding harness running a single session typically delivers one story, a few hundred lines of code. The factory is an orchestration layer above such harnesses, aimed at larger deliveries: a whole product or a major refactoring. It runs agents through any ACP-compatible harness. Runs can be steered and observed while they execute. A stopped launch resumes from state on disk, and work already merged is not redone.

![Key actors arranged as a pyramid where altitude is cost per call and width is call volume. From the top: the operator, the frontier architect flow once per iteration, workhorse orchestration agents, and parallel task flows in git worktrees. Artifacts on disk carry direction down and concerns up: the architect sets the direction, and orchestration agents and tasks settle what they can within it. A deterministic kernel launches and validates every agent. Agents run on configured harnesses, all through ACP via acpx.](actors.svg)

## The problem

Each row below is a problem that appears when the delivery grows past a story. The historic answer is one of two things: a model spending tokens, or a human spending attention. Neither stays affordable as the delivery grows: the frontier tier costs roughly 40–80x the workhorse tier, and a coordinator model on its own spends about 15x the tokens of a chat.

|Problem as the delivery grows|What has been tried, and where it stops|Factory response|
|---|---|---|
|The task outgrows one context|One long session with a bigger window or a summary. Long contexts degrade — facts in the middle get lost — and every token is paid for at the session's price.|One focused task per session, with a context pack that indexes rather than pastes; compaction at the end of a turn while the cache is hot; workhorse models for defined work.|
|Several tasks must run at once|Orchestrator apps that run one agent session per worktree. The human sequences, reviews and merges, and conflicts surface at merge time.|A DAG under named semaphores; one worktree per task; gates once per tree; merges one at a time; a steward only on conflict.|
|Someone must decide what comes next, in what order|A coordinator model, or a detailed plan up front. Coordinator swarms spend tokens on mechanics and tend to take over hard work; detailed plans go stale and outgrow the code.|A deterministic kernel sequences the work. A frontier architect sets the technical direction once per iteration (milestones, known issues, the solution space), not a task list. The PM and the plan checker turn it into tasks and settle what they can within it; only what needs a principal engineer reaches the architect, at a boundary.|
|Quality must hold across parallel work|The author reviews its own work, or a reviewer with the same context. Self-preference bias favors the author's output, and more than half of review findings are not useful; the rest can loop.|Fresh-context review; QA owns the tests; gates keyed by tree; bounded rounds with a last call; optional adjudication that merges several reviews; concerns funnel up.|
|The test suite outgrows the merge|Every test before every merge, which queues the merges behind the slowest suite, or the full suite nightly on main, where a failure surfaces a day after the change and waits for a human to triage it.|A fast gate on every tree; QA runs the slow suites its task puts at risk; a tester runs the rest beside the iteration, and what it finds comes back as concerns.|
|The work spans launches, days or quota windows|A script that restarts from scratch, or a human who re-plans after every stop. Work already merged is repeated or lost.|State on disk; resume after an interrupt, relaunch at a boundary; drain on a bound; kept branches; idempotent recovery.|
|The bill|Cheap models everywhere and lose on hard work, or frontier models everywhere at 40–80x.|Tiers bound to roles; escalation only for architect-flagged complexity or a deterministic failure rule; frontier attention at boundaries; waste measured per merged task.|

**Scale.** These rows map onto the goal sizes: trivial (one launch), task (one flow), epic (an architect plus a task DAG), saga (subarchitects per epic). The front agent picks the smallest rung, so structure is paid for only when the delivery needs it.

**Economy.** Two numbers shape the design: the 40–80x frontier gap and the ~15x cost of model coordination. So coordination is code and costs zero tokens, frontier work is rare and happens at boundaries, and waste is measured. Broken CI/CD, over-reaching reviews and unfocused tasks can waste more than half of the tokens spent, which is more than any choice of model saves.

## Actors

- **Kernel**: a deterministic script, not a model. It launches agents through harnesses and validates their artifacts against schemas. It dispatches the task DAG under named semaphores, owns git, worktrees and merges, and runs the gates. Its state is on disk.
- **Front agent**: a cheap model. It classifies the goal as trivial, task or bigger, implements trivial goals itself, and prepares the context pack.
- **Architect flow**: frontier tier, consulted once per iteration, after cheap agents prepare its context. The architect evaluates the repo against the intent. It is a principal engineer, not a task master: it owns the technical direction and makes the final call on problem solving. The plan gives each milestone a demoable done, the direction, known issues and the solution space, with task bullets only where it wants to split or emphasize work. It also writes a **delivery status** that maps each intent slug to satisfied, planned or TBD. A plan review runs in a fresh context, is advisory, and flags over-prescription. In a saga, subarchitects own the epics. See [The architect flow and the orchestration agents](#the-architect-flow-and-the-orchestration-agents).
- **PM**: the task master. It converts the plan into focused task files, a DAG and dispatch sets. It folds concerns and debt that need no technical decision into pending tasks or follow-ups, asking a cheap fact finder when unsure. It also repairs artifacts the kernel cannot read and triages steers.
- **Task flows**: one git worktree per task. A task achieves its goal within the architect's solution space and fixes the concerns reasonable in its scope. The implementer delivers the change plus a test, QA owns the tests, and the reviewer judges correctness and the task goal without narrowing the scope. Done-when is prescriptive where a boundary must hold. For optimization or exploration it is broad: done is what was tried and what limits further gain. Gates run once per tree, and tasks merge into the goal branch one at a time as they pass. Workhorse models handle this volume; an escalation alias takes only tasks the architect flagged as complex and steps that keep failing. The steps of each task type are configured; see [Task types and flows](#task-types-and-flows) and [Alternative models and escalation](#alternative-models-and-escalation).
- **Plan checker, steward, infra agent**: workhorse-tier gatekeepers.
  - The plan checker is the technical tier below the architect. Within the architect's direction, it judges whether a concern is real and whether a missed done-when means the goal failed. It then restates or adds tasks, or calls the next iteration.
  - The steward runs only on a merge conflict or a red goal branch.
  - The infra agent supplies the gate commands. When a check fails, it decides whether the cause is infra or the code is really red.
- **Tester**: with fast and slow gates on, runs the slow suites on the goal branch beside the iteration and reports failures as concerns. See [Fast and slow gates](#fast-and-slow-gates).
- **Review findings are treated as concerns.** Anthropic's ship review process and other review studies report that more than half of review findings are not useful.
  - In the default mode, the author applies a finding only if it is net positive and in scope, and otherwise explains why not.
  - In validate-review mode, selected by config, several reviews may run and a separate adjudicator merges their findings before the author sees them. The kernel skips adjudication when no review reports findings, and the adjudicator's outcome either triggers another author iteration or ends the round.
  - Every step delivers one outcome file, `outcome/<step>.yaml`, which the kernel validates against the step's schema.
- **Harness layer**: agents run on the harnesses the config assigns. See [Harness and model configuration](#harness-and-model-configuration).

![A six-stage concerns funnel (implementer, reviewer/QA, PM, plan checker, architect, human), each stage solving what it can before a more expensive one sees the rest, next to relative cost per unit of work: kernel 0, simple 0.1–1x, workhorse ~2x, escalation ~20x, architect ~50x. A callout lists the sources of waste, including a frontier architect pulled into task-level fixes. Chips list the token-saving mechanisms.](economics.svg)

Concerns pass through stages in a fixed order: implementer → reviewer → PM → plan checker → architect → human. Each stage sees a different scope and solves what it can; a problem settled earlier, within the architect's direction, costs less. The architect gets what needs a principal engineer: a change of direction, a pattern across tasks, a cross-layer or interface change, a conflict with the intent.

Context is kept small in four ways:

- The architect's context pack is an index of links, not pasted content.
- A session is compacted at the end of its turn, while the prompt cache is still valid.
- Gates run once per tree.
- The gate result goes to the agents that follow.

## Task types and flows

![Three panels. A task file names the type poc; the process config maps the type to its flow, group and useWhen line; each step of the flow names a prompt and an alias; the run config maps each alias to a harness, model and effort. The nine shipped types with their steps and results: development, computer-use, noqa and trivial merge; spike, fact-finder, poc and analysis end in findings, a report or a product outside git; promote is an operator barrier. One iteration's DAG that mixes fact-finder, PoC, development, docs, computer-use and promote tasks.](flows.svg)

Work in a large delivery is not uniform. A docs fix needs no QA, a dashboard change needs someone to exercise the running product, and an open design question needs evidence rather than a merge. A single fixed pipeline either spends QA and review turns where they add nothing or under-checks the risky work. A coordinator model that improvises the sequence for each task pays frontier tokens for that decision every time.

A task file names a **type**, and the process config maps the type to a **flow**: a bounded sequence of steps. Each step names the prompt it renders, which is the role, and the alias it runs on, which is the model choice, so the same prompt can run on another alias without declaring a new role. A step also carries its change-request bound, the alternates and escalation it may use, the semaphores it holds, and how a follow-up turn continues: in the same session, fresh, or on another model. The kernel knows only two kinds of task: development, a change that merges, and spike, findings that never merge. Everything else, including which roles exist, is configuration. A new role is a new prompt template; only a new output schema needs a kernel change.

Each type carries a one-line `useWhen` that is rendered into the architect, PM and plan checker prompts. Planners therefore choose among the types the config actually defines. A project that adds a type, for example a TDD flow (interface and test author, then implementer, then review) or a flow with a security review step, makes it available to the planners on the next render.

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

Every loop in a flow is bounded. Each step that can request changes has its own budget, and its last round is a last call (ship with the concerns recorded, or park) rather than another round. A merge conflict gets one steward turn inside the task.

**Research and PoC tasks.** The architect plans risk and uncertainty first. A direction that cannot be settled from what is known becomes a knowledge task instead of a guess: a fact-finder for documented behavior or library research, a spike for a question only evidence answers, an analysis for a tradeoff, a PoC to try an approach without production intent. Spikes, fact-finders and analyses run on a separate `researcher` alias, so research can go to a harness and model suited to search and subagents while implementers stay on focused workhorse models. `nogit` types keep throwaway code and notes off the goal branch. The architect can chain the outcome without another consult. For example, PoCs of approaches A, B and C run, then a task implements the best of them or a synthesis. The architect hears back only if a stated condition holds ("Z does not work"). Other findings reach the next architect consult, and intent slugs that depend on them stay TBD in the delivery status until the architect decides them. These types are configuration like any other: a project can split research into library, codebase and web research, or remove a type it does not use.

**Types coexist.** One iteration's DAG mixes types, and each task runs its own flow in its own worktree. A development task that depends on a PoC starts after the PoC finishes, while unrelated work proceeds. Development tasks merge one at a time. When the goal branch is red, development dispatch waits for the CI/CD repair, while spikes, fact-finders and PoCs keep running because they do not need a green tree. The PM and the plan checker can issue any configured type as a follow-up.

## The architect flow and the orchestration agents

![Two panels. The architect flow by launch reason: an initial consult runs context prep, architect, plan review, an architect return only on technical concerns, and the PM; later consults first run the plan checker and add a code review on the architect's session. Config can add steps, alternate two step lists by iteration and add subarchitects in a saga. The iteration loop: the architect flow sets the direction; the PM turns it into tasks and folds concerns and debt into follow-ups; task flows run in parallel worktrees; merges one at a time, the steward at wave end on a conflict or a red goal branch, the PM's stall decisions and the plan checker, which makes the technical calls within the direction and either sends follow-up tasks back to the task flows or ends the iteration at a boundary where green kept branches land. Steers enter through the PM.](iteration.svg)

The frontier consult is the most expensive call in a run and the one whose mistakes spread furthest: a wrong plan turns into tens of wrong tasks. Three things keep its cost down and its output checked. Cheap agents prepare its context. A review in a fresh context reads the plan before any task is derived. Workhorse agents settle, within the architect's direction, what would otherwise pull the architect back in the middle of an iteration.

**Principal engineer, not task master.** The factory's own self-builds showed the cost of the opposite. 97% of tasks came from architect plan bullets, and every plan-checker report escalated. Local debt became architect-written tasks, and a done-when that did not follow from its task parked green work until the architect restated it. Instead, the architect owns the direction: design, flow, demarcation, known issues, the solution space and system-wide problems. It may still split work into tasks or emphasize some. Follow-ups, splits and local debt are settled below it. It may set a limit on a task where it is really required, saying why. Plan review may challenge it, and the task or the PM treats it as soft when a better solution exists within the goal. The architect is principal, not gospel: its mistakes must not create expensive loops of park, restate and re-emit.

**The architect flow is configuration.** `architecture.flows` selects the consult's steps by launch reason: initial, concerns, iteration done, steer or relaunch. In the shipped config, a first consult runs architect → plan review → PM. Later consults add a code review of what landed since the last consult, run on the architect's own session so that context it has already paid for is reused. Plan review runs one fresh, read-only turn per configured reviewer alias. It is advisory, and the architect returns to it only when it raises technical concerns. Any step id other than the built-in ones runs one agent turn with its own prompt and alias, so a project can add a security architect, a design review or a previous-run assessment without a kernel change. `parity` alternates two step lists between even and odd iterations, for example to run a costly review on every other consult. In a saga, `hierarchy.depth: 2` adds a subarchitect consult per active epic. Calibration presets (`autonomous`, `principal`, `detailed`) set what the architect decides alone and what blocks on the user.

**Orchestration agents.** Three workhorse-tier roles take work that would otherwise reach the architect or a human:

- **PM.** Turns the plan into task files, a DAG and dispatch sets, and repairs artifacts the kernel cannot read. It makes no technical call and follows the architect's direction rather than second-guessing it, so there is no PM–architect disagreement to settle. It folds concerns and debt that need no technical decision into pending tasks or follow-up tasks, without scope creep. A cheap fact finder can tell it whether a decision above it is needed. It triages steers, and when dispatch stalls it decides each park: amend, split, replace, cancel, or leave it for the architect. The PM stage is a step list as well (`pm.steps`), so a project can add a turn before or after task derivation. An unusable PM turn gets a fresh retry on the same alias; after two failed turns it climbs to the PM alias's `escalateTo` alias, which may stop with one question for the architect.
- **Plan checker.** Runs before every architect consult. It checks the plan's status against the repo, reading recorded gate results rather than rerunning gates. It is the technical tier below the architect: within the architect's direction it judges whether a concern is real and whether a missed done-when means the goal failed. When dispatchable work runs out and the plan can still progress within the architect's direction, it emits follow-up tasks and the iteration continues, up to `planCheckRounds` rounds (default 2). Otherwise it hands over to the next consult. The frontier model is then not consulted for the last few fixes of a plan it has already settled.
- **Steward.** Conflicts are normal when tasks run in parallel. A conflicting merge first gets one resolve turn inside the task: merge the goal head into the task branch, resolve, rerun the checks, merge again. A resolution that changed files beyond the conflict goes through QA and review. At wave end the steward takes the conflicts that are left and repairs a red goal branch. What it cannot resolve goes to the architect, with pointers to the branch and worktree.

## Configuration layers and prompts

![Two panels. The repo, process and run layers side by side, each with its file, owner and contents; the process layer names the alias reviewer, and only the run layer maps it to a harness and model. Rendering one prompt: each file is looked up in the run prompt directory, .factory/prompts, the process prompt directory and the shipped prompts, and the first hit wins; LiquidJS renders the template in strict mode with values taken from config and schemas.](config.svg)

With everything in one config file, a model swap, a new gate and a flow change all edit the same file, and a team cannot share one process while each operator runs different subscriptions. Prompts copied between roles drift: one copy of a rule is fixed and the others are not.

**Three layers, one concern each.**

| Layer | File | Owned by | Holds |
|---|---|---|---|
| Repo | `.factory/repo.yaml`, tracked | the project | base branch, layout, setup, gates and their report formats, gate semaphores, coding rules, commit template |
| Process | `config/process.yaml`, overridden key by key by `.factory/process.yaml` | the process designer; the package ships a default | task types, flows, the architecture flow, PM steps, hierarchy, calibration presets, step semaphores; aliases only, never models |
| Run | `.factory/run.yaml` or `--run-config`, local | the operator and the machine | aliases mapped to harness, model, effort and subscription; fallbacks and `escalateTo`; harness bindings; overall, harness and subscription semaphores; limits, quota, prices, paths, sandbox |

Aliases are the only link between the process and run layers. Model and harness names therefore appear only in the local run config, never in code, tests or tracked config. Two machines with different subscriptions run the same tracked process, and trying another model is a run-config edit; `extends` lets a variant state only what it changes. Each layer is schema-validated on load. `factory validate` checks the three together for consistency, for example that every alias a flow names exists and that semaphore declarations agree, and pre-flight probes every harness leg before a turn uses it.

**Prompt templates.** Every prompt the kernel sends is a LiquidJS template, including the follow-ups: resume, reminder, repair, last call and rescue. Shared rules (the scope rule, calibration, the outcome contract, the code standard) are partials that each role includes rather than copies. Values owned by the config or the kernel schemas, such as task types and their `useWhen`, tiers, gate commands and task-file fields, are rendered into the prompt, not retyped, so a prompt cannot describe a type or field that does not exist. Templates render in strict mode, where an unknown variable is an error rather than an empty string.

**Overlays.** Templates resolve per file, most specific first: the run config's `promptsDir`, the repo's `.factory/prompts/`, the process config's `promptsDir`, then the shipped `prompts/`. A project can override one template, say the reviewer's, without forking the rest. The repo's `codingRules` replaces the shipped clean-code partial, and the selected calibration preset appends its criteria. `factory prompts --dry-run` renders every prompt the loaded config names, so the effect of a shadow or a config change can be read before a launch. The lint gate fails a fragment that no template reaches and a paragraph duplicated across fragments.

## Harness and model configuration

![Roles bind to aliases. Config maps aliases to harness legs, every harness reached through ACP via acpx and set apart by its harness profile. Legs draw on subscription pools, and the kernel routes alternates, fallbacks and escalation around exhausted pools.](harness.svg)

- **ACP is the access layer.** Every harness is reached through the Agent Client Protocol, with acpx as the headless client (persistent sessions, embeddable runtime). Claude Code and Codex are reached through their ACP adapters. There is no custom adapter; one would need measured evidence that ACP loses something needed.
- **A harness is a profile.** What sets a harness apart is one YAML file: the agent command, its effort option, how it reports a compaction, its own model roles and its own config files. The repo and the run config overlay it. Adding a harness is adding one file, with no code change.
- **Generic where ACP stops.** ACP reports a compaction but cannot request one, so the factory sends `/compact` and counts it only on evidence: the compaction event, the harness's own words, or a smaller context on the next turn. Mid-turn steering, used for the silence probe and the operator's steer, goes through acpx for every harness that accepts it.
- **Roles reference aliases, not models.** The run config maps each alias to harness legs and subscriptions; see [Configuration layers and prompts](#configuration-layers-and-prompts). Pre-flight checks probe every leg (binary, effort, auth, model role) before it is used.
- **Tested by rotation.** The operator rotates harnesses across launches: omp, OpenCode, Codex, pi, Claude Code, agy and Command Code. Harness-specific assumptions therefore get exercised and caught.
- **Session portability.** A session resumes within its harness. Across harnesses, a session can move only in some directions; when it cannot, the agent starts from the context pack.

### Alternative models and escalation

Retrying a failed turn on the same model tends to repeat the failure, a reviewer on the author's model favors the author's output, and the escalation tier costs about ten times the workhorse tier per unit of work. The kernel therefore routes each turn explicitly. The alias a step's turn runs on is chosen most specific first:

1. **Task tier.** When planning, the architect can mark a task complex, and the task's producing steps then run on the named implementer-tier alias. Complex is not large: a large scope is split into several tasks instead. The architect can also set the tier at a later consult, for a task whose last round failed differently from its first.
2. **Different-model follow-up.** A step can run its fix turns or later review rounds on a named alias, and can carry its compacted session along where the harness pair allows it.
3. **Step escalation.** `escalation: { afterLaunches: N, alias }` on any step (implementer, QA, reviewer, adjudicator) moves the step's following turns to a stronger alias once the step has been launched N times for the task. The kernel counts launches from its records, so the rule is deterministic and survives restarts.
4. **Alternates.** After a failed launch (no outcome after the reminders, a declared failure, or fix rounds exhausted on red gates), the next attempt runs on the step's next alternate rather than on the model that just failed.
5. **The step's alias.**

Within the chosen alias, fallbacks handle infrastructure: a quota stop, a crash or a provider refusal moves the turn to the next leg, in the same worktree. Alias order applies to a step's first turn and after a leg fails: a step's next turn otherwise starts on the leg that holds its session, so a fallback does not cost the step its context. Quota is a state of the subscription pool. It is latched until the provider's stated reset, or for a configured interval, and is shared across aliases, launches and goals on the machine, so no other turn calls a pool that is known to be exhausted. The architect alias falls back only within its own subscription, so a quota stop never hands the plan to a workhorse model. Different steps of one flow can sit on different models, which is how review runs on a model other than the author's.

## Goal sizes

![The front agent routes the goal into one of four columns. Trivial: the front agent implements it. Task: one task flow. Epic: architect, PM, and a DAG of tasks. Saga: a top architect, subarchitects and a PM per epic, all merging into one goal branch.](scaling.svg)

- **Four goal sizes.** The front agent picks the size.
  - A trivial goal costs one cheap launch.
  - A standalone task never reaches the architect. If the task turns out to be out of scope, it is upscoped.
  - An epic gets one architect consult per iteration.
  - A saga is split into epics owned by subarchitects, at most two levels deep. Subarchitects report bottom-up and receive direction top-down.
- **Parallel architect flows (option).** With `allowParallelArchitectFlows` set in a saga, an escalation owned by one epic drains only that epic and consults its subarchitect, while the other epics keep dispatching. A red goal branch, conflicts between epics and matters for the top architect still drain the whole goal. The option is off by default, and then every escalation drains the whole goal.
- **No fixed size limit.** A goal may span many epics and tens of tasks per iteration, across as many resumable iterations as it needs. The architect plans the road to completion with risk and uncertainty first. Details that cannot be settled yet wait for a spike; unblocked work proceeds meanwhile.
- **Parallelism is limited only by the DAG and semaphores.** See [Parallelism and semaphores](#parallelism-and-semaphores).
- **Integration.** Tasks merge one at a time as they pass. Before every turn or check, the goal branch is merged into the task branch. A red CI/CD on the goal branch is repaired before other work is dispatched.
- **Multiple repositories.** See [Multi-repo projects](#multi-repo-projects).

## Parallelism and semaphores

![Two panels. One admission in four steps: ready work is ordered with CI/CD repair first and started tasks before new ones; the step's alias is picked from task tier, different-model follow-up, step escalation, alternate and the step's own alias, most specific first; the alias's legs are walked, skipping a quota-latched pool and a full pool semaphore; the first leg with every semaphore free is admitted. Below, named semaphores declared by the run, process and repo layers, with their taken and free counts.](dispatch.svg)

Parallel agents compete for limits of different kinds: a subscription that allows one or two concurrent sessions, a harness's process count, the machine's cores, and test resources that cannot be shared, such as a single test database, a fixed port or a browser. One "at most N agents" cap either runs into quota errors and flaky tests, or leaves capacity idle when only one resource is the bottleneck.

Concurrency is expressed as named counting semaphores, `{ name, max }`, each declared by the layer that owns the resource:

- **Run layer**: an overall cap on agent turns, per-harness caps, and one per subscription pool. Every subscription gets a semaphore automatically, with max 1 unless it is declared.
- **Repo layer**: gates and test resources. An integration suite that needs an exclusive database declares max 1. Per-worktree scratch directories in a gate's `env` keep other suites apart without a lock.
- **Process layer**: flow steps or agent kinds, for example at most one browser QA at a time.

Names are global, so a step can reference a resource the repo declares. A turn takes one count from each name it references, once, however many ways it references it.

**Dispatch.** The DAG decides what may run in parallel. Ready work is ordered: CI/CD repair first, then merge-side work, then started tasks with those deeper in their flow first, then unstarted tasks, those of an already started epic first and then those that unblock the most dependents. Finishing started work before opening new worktrees keeps open trees and conflicts down, because task branches are cut from the tip of the goal branch and a later branch then already contains the finished work. For each action the kernel picks the alias as described in [Alternative models and escalation](#alternative-models-and-escalation), walks that alias's legs in order, and admits the first leg whose semaphores all have a free count. A turn whose primary subscription is saturated can therefore start on a fallback leg that draws on another pool instead of waiting. A turn that resumes a session starts on the leg holding it and waits for that leg's semaphores; the other legs follow in alias order only after it fails.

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
