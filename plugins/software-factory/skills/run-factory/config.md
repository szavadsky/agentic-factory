# Config

[[ctxOnly:ConfigLayersAndValidation]] Merged in order: package defaults, then the repo layer, then the run layer.
Every layer is validated on load and one report names the file and key that
failed. `factory validate <.factory/repo.yaml|run.yaml|process.yaml>...` checks
each named file with the gate's validators; for a repo, process or run file it also
checks the three layers together (see
[Validating a run config](#validating-a-run-config)).

## Repo layer — `.factory/repo.yaml` [[RepoLayerConfig]]

Tracked. Names the base branch, the project layout, the artifact backend and
root, the setup commands and the gates every task branch runs.

```yaml
baseBranch: main
gitBackEnd: { name: repo-xml, layout: repos.xml }  # optional; multirepo backend and its layout
artifactRoot: .factory/artifacts
identity: { name: Factory, email: factory@example.com }   # optional commit identity
setup: [bun install]
gates:
  - id: unit
    command: bun test --reporter=junit --reporter-outfile=reports/junit.xml
    format: { junit: reports/junit.xml }       # report the command writes
  - id: integration
    command: ./scripts/integration-tests
    format: { ctrf: reports/ctrf.json }        # standard test report
    semaphores: [integration]                  # semaphores held for the whole command
    minimum: { cpuPercent: 25, memoryMb: 1536 } # optional; free resources the run needs
    waitSec: 1800                              # optional; longest wait for both
    env: { TMPDIR: .cache/gate }               # per-worktree scratch directory
semaphores:
  - { name: integration, max: 1 }              # named limits shared by gates and turns
gateBaseline: false                            # optional; true also runs fast gates on each task's cut tree
codingRules: .factory/prompts/coding-rules.md  # optional; replaces the factory default include/rules/clean-code partial
parkRoutes:                                    # optional; the PM stall turn's per-cause default
  gates:                                       # keyed by the kernel's closed cause vocabulary
    action: amend                              # amend | cancel | replace | split | leave
    reason: fix the named gate on the kept branch
    exception: the gate is already red on base or the repo config
commitMessageTemplate: 'ABCD {{taskSlug}}: {{taskShortDescription}}\n\n{{shortAgenticDescriptionOfChanges}}\n\nRelated reqs: {{relatedIntentSlugs}}'  # optional; landing squash commit template
```

- Gate `env` values: a relative value is a per-worktree directory the kernel
  creates and exports absolute, so two worktrees never share one; an absolute
  value passes to the command as written; config validation never fails on an
  env value. Mechanical commits exclude the relative directories.
- Gate runs in different worktrees run in parallel. A gate waits only for its
  lease: one permit of each semaphore it names in `semaphores` plus the free
  resources in `minimum` (`{ cores, memoryMb, cpuPercent }`), granted together
  across every launch, agent and person on the machine, highest dispatch rank
  first ([leases.md](leases.md)). A gate that names neither never waits. The
  wait never counts against `timeoutSec`; past `waitSec` (default 3600) it is an
  infrastructure fault, never a red gate.
- `format` names the report the command writes (`junit`, `ctrf` or `sarif`);
  the verdict is the command's exit code plus timeout, plus error findings
  inside a well-formed report (`junit`, `ctrf` and `sarif` alike — a runner
  that exits 0 despite failures is still red); a missing, empty or malformed
  report is only a note beside the exit code, never the settler;
  `format.junit` is exported as
  `FACTORY_JUNIT_PATH`; a tool with no report uses a declared `regex` list, and
  `noise` lists regex patterns for runner lines ignored by the log fallback.
  Findings survive assertion values and timings: a report failure the base did
  not record is the task's, even under an already-red gate, and a gate that
  names no report finding keeps its output-line signatures. Every report
  normalises to check, tool, file, line, rule, severity, message and
  fingerprint. `ctrf` is validated by the `ctrf` reference implementation,
  `junit` is converted with `junit-to-ctrf`, `sarif` is validated against the
  OASIS 2.1.0 schema, and `regex` reads named `file`, `line`, `rule`,
  `severity` and `message` groups (the whole match is the message when none is
  named). A test report's red summary names its failing findings; a gate with
  no report still works by its exit code and log.
- Every gate run exports `FACTORY_SKIP_TESTS_PATH` naming the goal's
  `cicd-skip.json`: the one skip list every task worktree's gates read. A test
  runner must leave the listed test files out, or CI/CD skips do not apply;
  `FACTORY_SKIP_TESTS_EXCEPT` names the repair task whose own entries its run
  ignores.
- `advisory: true` on a gate records and shows its red with its log but never
  blocks: it opens no fix round, parks nothing and leaves the merge and goal
  head green. A task file's `advisory: true` makes every check of that task
  advisory the same way; the reviewer and steward still read the red, and only
  the kernel's blocking rules skip it.
- `tier: fast | slow` on a gate (absent is `fast`); task checks, merge checks
  and the baseline run only the fast tier, so a slow gate never runs on a
  merge. `describe` is the one line naming what a slow gate checks.
- `codingRules` names a repo-relative Markdown file that replaces the factory
  default `include/rules/clean-code` partial in the implementer, QA, reviewer,
  steward and adjudicator prompts. Absent renders the default; present replaces
  rather than appends; a missing file is a config error, and the path cannot
  escape the repo.
- Gates run once on the base; a red base is recorded and warned once, not fatal.
  An infra baseline run keeps the last trusted per-repo set instead of emptying
  it: the verdict note names that commit, and with no trusted baseline ever it
  notes baseline unknown. `gateBaseline: true` additionally runs fast gates on
  the cut tree, keyed by tree; a failure that is red at cut bypasses that task's
  verdict per test identity (else per script) and is recorded once in the gate
  ledger. Default off.
- With no `gates` configured, the goal's `infra.yaml` (written by the shipped
  `infra` ingestion step) supplies the commands the task runs; a configured gate
  always wins. Each discovered gate names a command, `tier: fast | slow`, the
  observed `status` (`green`, `yellow`, `red`) and optional `flaky`/`notes`;
  discovery fills an empty repo config only, and the observed status is
  advisory — the kernel runs the command and judges the tree — and reaches the
  first context pack before the architect's turn.
- A launch that resolves no gate stops before dispatch with that cause; set
  `requireGates: false` on the repo layer when the repository intentionally runs
  none.
- The tracked layer names no worktree root: checkouts and sessions belong to
  the run layer.
- `parkRoutes` is advice, not a rule: the kernel carries no per-cause default,
  the PM's stall brief renders the repo's route for the park's cause, and a
  cause with no entry is the architect's (`leave`). The PM may choose any
  decision the park's records and branch support. Legacy cause kinds
  (`infra-repeat`, `round-limit`, `review-rejected`, `upscope`) stay accepted read-only in routes, record parsing and the
  `records --cause` filter; no producer writes them.
- `commitMessageTemplate` configures the squash commit message landed on the
  goal branch for every merged task (including steward- and conflict-resolved
  landings, whose commits sit on the task branch and reach the goal branch only
  through that squash). Absent, the kernel keeps `factory: merge {{taskSlug}}`.
  Supported parameters:
  - `{{taskSlug}}` — the task slug.
  - `{{taskShortDescription}}` — the task file's one-line `title`.
  - `{{shortAgenticDescriptionOfChanges}}` — the latest reviewer `changeSummary`,
    falling back to the latest implementer `changeSummary` (for review-less
    flows), or empty when none is recorded.
  - `{{relatedIntentSlugs}}` — the task file's `relatedIntentSlugs`, rendered
    comma-separated.
  `\n` escapes become real newlines. An unknown `{{param}}` fails repo-config
  load rather than rendering silently. In multi-repo mode, only the manifest
  repo's (or workspace's) `.factory/repo.yaml` is read — a sibling repo's
  `repo.yaml` is never read — and the template is rendered once per landing and
  used verbatim for every changed repo's squash commit.
- `gitBackEnd` selects the project layout by backend name. Absent or `git` is
  the single repository the config was loaded from. `{ name: repo-xml, layout:
  <repo-relative path> }` reads a repo XML file (the `manifest`/`remote`/
  `default`/`project` subset) in a workspace launch — the factory points at
  the workspace root, a plain folder or a git folder (a repo whose only
  commit tracks the factory config and layout) — and projects are checkouts
  under that workspace root (nested `a/b/app` allowed; default `path` is the
  `name`). The primary repo's goal checkout is on `factory/<goal>`, goal setup
  gives every other project the same-named ref too (cut from that project's
  current checkout, and recut on relaunch if it was deleted), and landing
  advances that ref in each changed project; goal artifacts, sessions and
  records live under `<worktreeRoot>` (`artifacts/<goal>`, `.records`,
  `.sessions`), outside every checkout. `primary="true"` (one project at
  most) names the primary, default the first project. A task gets one
  worktree per project under `<worktreeRoot>/<goal>-tasks/<slug>/`, mirrored
  to each project's workspace-relative path, and its gates run once in that
  combined parent. Prompts name every project's worktree. Pre-flight checks every project's roots and
  base branch, and its base gates run once per project against that project's
  `factory/<goal>` branch. A one-project layout keeps the single worktree and
  today's prompt, unchanged. Elements and attributes outside the subset are
  config errors. (Compatibility: launching from the manifest repo itself
  still works — the manifest must list that repo as a project, it is the
  primary, and `primary="true"` on any other project is a config error.)
- `artifacts` selects the store by backend name, not by path:

  ```yaml
  artifacts:
    backend: same-repo               # folder (default) | same-repo | git-repo
    root: .factory/artifacts         # optional; defaults per backend
    remote: ../factory-artifacts.git # git-repo only: local path or URL
  ```

  `folder` keeps a plain, gitignored directory (defaulting to `artifactRoot` in
  single-repo projects and `<worktreeRoot>/artifacts` in multi-repo projects)
  and writes a `*` `.gitignore` when it sits inside the repo. `same-repo`
  requires a root inside the repo that the repository does not ignore, and
  warns with multi-repo `gitBackEnd` because store landing commits reach only
  the primary repository; it commits every kernel write to the
  main checkout's branch, so artifacts never sit unmerged on a task branch;
  the store replaces its own folder `.gitignore` and commits nothing under
  `sessions/`, `logs/`, `raw/` or a `.jsonl`/`.ndjson`/`.log`/`.tmp` name.
  The same private-artifact rule guards every mechanical commit, so a seeded
  transcript, log or raw agent I/O file anywhere in the repository refuses the
  commit instead of landing. `git-repo` keeps a separate repository (default
  root `<worktreeRoot>/artifacts`, outside the repo), clones `remote` when
  absent, and commits and pushes every write; a local bare repository needs no
  network. A same-repo root must be inside the repository and a git-repo root
  outside it, so one repository never absorbs the other's history.

### Adding and tiering checks (architect procedure) [[AddingAndTieringChecks]]

Checks change through a plan task that edits `.factory/repo.yaml` `gates[]`;
there is no CLI to edit gates.

- **Add a check**: append a `gates[]` entry with `id` and `command` (plus
  `format`, `env`). Set `tier: slow` for a check too long for the fast path
  (absent is `fast`), and give it a `describe` line naming what it checks. Add
  `semaphores: [<name>]` for a check that needs a shared resource, declaring
  the name under `semaphores:`.
- **Change a tier**: edit `tier` (and `describe` when it becomes slow) on the
  existing entry; change nothing else in the gate.
- **This repository**: the gate commands run named suites, so a check moves
  between tiers by moving its test file between suites in
  `config/test-suites.json` (the `fast` suite against
  the slower ones), in the same task.
- **When it takes effect**: the repo config is read at launch, so a landed
  change applies from the next launch, not to the running goal.
- **Promote slow to fast** only when the pack's gate walls show it running well
  inside the fast budget, stable (not flaky) and catching what fast misses.
  **Demote fast to slow** when its wall eats the fast budget, it is flaky, or
  another fast check already covers it. Judge from the walls in the pack, never
  from a guess; with no walls recorded, leave the tier and plan the
  measurement first.
- **At bootstrap** the discovered gates (the `infra.yaml` commands with their
  `speed`) are persisted into `repo.yaml` `gates[]`, `speed` becoming `tier`,
  so later launches run configured gates instead of rediscovering them.

## Process layer — `config/process.yaml` and `.factory/process.yaml` [[ProcessLayerConfig]]

The package file is the default; the repo file is an optional override. The
override merges key by key, so it may retarget one flow, boundary step or
architecture field without restating the rest. Task and architect flow steps
merge by id: an entry with a known id patches that step, a new id is inserted
before the next step the override names, and `enabled: false` drops a step.
Every step that runs an agent turn may name a `role`: the per-agent alias an
operator rebinds in run.yaml (`aliases.<role>`); when run.yaml does not define
the role, the step runs on its declared default `alias`. A role with no
default and no run.yaml entry fails pre-flight. A custom ingestion step
needs its prompt and an alias or role like a flow step. Script steps
(`checks`), built-in flow steps, and prompt-only specs (`planReview`,
`planReturn`, `subarchitect`) take no `role`: nothing resolves one there. An
override of a step's `alias` keeps its inherited `role`, which wins when
run.yaml defines it; name `role` too to rebind the step.

`FACTORY_PROCESS_DEFAULT` names another default process file for the run;
tests point it at their fixture.

```yaml
steps:                           # reusable trouble steps a target may name
  resolve: { prompt: resolve, role: steward, alias: steward }
  stopped-task-settler: { prompt: stopped-task-settler, role: reviewer, alias: reviewer, review: true, changes: { max: 2 }, deliverable: verdict }
on: { conflict: resolve, red: implement, stuck: stopped-task-settler }   # trouble targets; a flow may set its own `on`
flows:
  implement-review:
    steps:
      - { id: implement, prompt: implementer, alias: implementer, schema: implement, alternates: [implementer-b] }
      - { id: qa, prompt: qa, alias: qa, qa: true, changes: { max: 2, to: implement }, deliverable: verdict }
      - { id: review, prompt: reviewer, role: reviewer, alias: reviewer, review: true, changes: { max: 2, to: implement }, deliverable: verdict }
  # A step may name its own tier bounds, each overridable per alias and run limits:
  #   - { id: implement, prompt: implementer, alias: implementer, schema: implement, timeouts: { noProgressMs: 1800000 } }
taskTypeGroups:                  # render order; each line tells a planner when to issue the group's types
  delivery: { useWhen: "the work changes the repo and lands through QA and review" }
  knowledge: { useWhen: "the next decision needs an answer, a finding or a report rather than a merged change" }
  barrier: { useWhen: "later work must wait for an operator action such as a build promotion" }
taskTypes:                       # every type names one group above
  development: { flow: implement-review, kind: development, schema: outcome, group: delivery, useWhen: "change meant to land in the repo and merge after QA and review" }
  spike: { flow: spike, kind: spike, schema: outcome, group: knowledge, useWhen: "question only evidence answers — finished with findings and never merged" }
  # An operator barrier: no flow turn runs; its readiness drains the launch and
  # stops it so the operator promotes the build before dependent work starts.
  promote: { flow: spike, kind: spike, schema: outcome, nogit: true, promote: true, group: barrier, useWhen: "a landed batch needs a build promotion before the work depending on it starts" }
ingestion:                       # the goal-start step sequence, in list order
  - { id: branch }               # records the goal branch the launch created
  - { id: front }                # the classifier; exactly one
  - { id: infra, prompt: infra, alias: pm, deliverable: gate commands and status }
  - { id: scout, prompt: scout, alias: pm, deliverable: code map, when: [bigger] }
boundary:                        # kernel turns outside any task flow
  architect: { prompt: architect, alias: architect, repairPrompt: architect-repair, deliverable: "plan edit or stop decision" }
  digest: { prompt: digest, alias: digest }
  front: { prompt: front, alias: pm, deliverable: "class, task, and pack" }
  intent: { prompt: intent, alias: intent, deliverable: "intent edit" }
  packprep: { prompt: pack-preparer, alias: pack-preparer, deliverable: "pack section list" }
  techlead: { prompt: tech-lead, role: tech-lead, alias: escalation, deliverable: "plan verdict" }  # own alias; without one it runs on `escalation`
  pm: { prompt: pm, alias: pm, deliverable: "task files" }
  report: { prompt: report, alias: pm, deliverable: "status report" }  # only with reports.agentEveryMinutes
  steward: { prompt: steward, alias: steward, deliverable: "merge resolution" }
  tester: { prompt: tester, alias: pm, deliverable: "slow-tier concerns" }
architecture:                    # plan review, before the PM derives tasks
  planReview: { prompt: review-architect, deliverable: "plan-review findings" }
  reviewers: [plan-reviewer]
  architectReturn: on-technical-concerns
  planReturn: { prompt: architect-review-return, deliverable: "plan edit and marks" }
  flows:                         # the consult's steps, selected by launch reason
    - { when: [initial], steps: [{ id: architect }, { id: planreview }, { id: pm }] }
    - { when: [concerns, iteration-done, steer, relaunch], parity: even, steps: [...] }
    - { when: [concerns, iteration-done, steer, relaunch], parity: odd, steps: [...] }
    - { when: [consult], steps: [{ id: architect }, { id: pm }] }  # a brief consult
pm:
  steps: [{ id: derive }]        # exactly one derive; any other id runs one agent turn
hierarchy:
  depth: 2                       # the default: the plan.md epic register is live; 1 opts out to one architect
  subarchitect: { prompt: subarchitect, repairPrompt: architect-repair, deliverable: "epic plan edit or stop decision" }
```

- An override's `architecture.flows` entry patches, by step id, the list each
  launch reason in its `when` runs (with `parity`, only on that parity), so it
  states only its differences; other reasons keep theirs. A new step that no
  later step places lands before `pm`. To add a step before the code review on
  later consults only:
  `{ when: [concerns, iteration-done, steer, relaunch], steps: [{ id: lint, prompt: lint, alias: reviewer }, { id: codereview }] }`.
  An entry that is a whole flow on its own (the `architect` step, ending in
  `pm`, every custom step with its prompt and alias or role, no `enabled`) is
  taken as written instead, and an override made of whole flows replaces the
  shipped list, as older configs expect.
- An `architecture.flows` entry may name `parity: even` or `parity: odd`; among
  the entries naming the same launch reason, the parity-matching one wins, so
  two consult flows alternate by iteration. An entry without a parity runs on
  either iteration.
- A flow step names the prompt it renders and the run-config alias it runs on,
  plus `deliverable`, `changes`, `repairPrompt`, `unfinishedPrompt`,
  `alternates: [alias…]`, `preparesPack: true` and `followUp`
  (`same-session` default, `de-novo`, `different-model`). `preparesPack: true`
  makes the step the flow's pack preparer: its outcome's `packSections`
  names the sections the script carries as one-line summary entries, and the
  boundary's `packprep` turn does not run for that flow, so the step must sit
  before the architect.
  The retry and follow-up behavior is in [kernel.md](kernel.md#flow-execution).
- A flow step's outcome takes only its schema's fields: an outcome with any
  other field is refused, naming it. The schema is the step's `schema` (a
  kernel outcome schema name), else the one `qa`, `adjudicate` or `review`
  implies, else the task type's, else `general`. `general` — also what the task
  types' `schema: outcome` resolves to — is the shared base alone (`status`,
  `summary`, `concerns`, `debtClosed`, `steerAnswers` and the legacy
  `forward`). A step that needs more fields names a `schema`: a producer step
  names `implement` to deliver `replies`, `changeSummary`, `cicdConcern` and
  `upscope`, and on a `general` step the kernel asks for none of them. A named
  schema must take the `verdict` or `qa` its step is gated on. An
  `architecture.flows` custom step takes no `schema`: it delivers the shared
  base plus `planReview`, or `packSections` when it sets `preparesPack`.
- A review reject is a change request: it spends `changes.max`, a fix
  round runs before the last call, and the last call parks the task
  `change-requests-exhausted`. There is no separate reject budget.
  `changes.to` names the earlier step that answers the request; without it
  the flow's first step does.
- `qa: true` makes the step an acceptance turn with its own verdict schema;
  `review: true` makes it a review turn. The boundary `steward` override
  is the wave-end steward prompt, not the conflict step's.
- `on` names the step that answers each kind of trouble: `conflict` (a squash
  merge conflicted), `red` (a gate failed) and `stuck` (the flow cannot go on).
  Each is independent and names a step of the flow or of the top-level `steps`;
  a name that matches neither is a config finding. A target that is no step of
  the flow runs only for its trouble.
- A target may also be an object. An object naming a step of the flow patches
  that step, for its ordinary turns too; give a target-only step its own id.
  An object with no `prompt` naming a library step patches that library step.
  The `stuck` step always answers with a review verdict, whatever the step
  delivers on an ordinary turn, so any step of the flow may serve as `stuck`.
- The `stuck` step's `changes.max` (default 2) bounds its own calls: it counts
  both `approve` and `changes`, and its last call refuses `changes` (approve
  with debt concerns or reject).
- The older `changeRequests`, a `resolve` step in the flow and a flow-level
  `stopped-task-settler` still load and read as `changes.max`, `on.conflict`
  and `on.stuck`; a `prompt: steward` on that `resolve` step reads as
  `resolve`. A flow-level `stopped-task-settler` without `alias` borrows the
  review step's role and alias, or the flow's first configured agent step's
  when it has no review step.
- `nogit: true` marks work whose product may live outside git: a spike type
  finishes without a committed report and never merges; a development type
  finishes with its report when it commits nothing and merges when it does. The
  shipped `fact-finder` and `poc` (spike) and `analysis` (development) types use it; `computer-use` is a development type
  with an extra browser acceptance turn before QA, and `noqa` is a development
  type for docs-only work that skips QA. A `nogit` task with no commits of
  its own runs no repo gates (no git edit to judge); commits are gated like
  development.
- `promote: true` on a spike task type makes it an operator barrier: no flow
  turn runs, the task's readiness drains the launch (in-flight turns finish,
  nothing new starts) and stops it so the operator promotes the goal build,
  then relaunches. The stop records the task finished, so the relaunch
  continues with the work depending on it. A promote type must be a spike: it
  never merges.
- `boundary` and `architecture` name the kernel turns. Every boundary step is
  required in the merged layer; the package default supplies them.
- `freshSessionWhen` maps architect-flow and plan-orchestration step ids to
  lists of conditions. A matching clause selects the initial prompt and normal
  alias order, even when a portable session exists. Fields in a clause must
  all match; any matching clause suffices. `[]` clears a shipped rule without
  restating a flow; `[{}]` always starts fresh. These are data, not scripts.
  For example, in `.factory/process.yaml`:

  ```yaml
  freshSessionWhen:
    architect: []  # keep the owner's session across iterations
    planreview:
      - { newIteration: true, scope: epic }
      - { reason: steer, parity: odd }
    techlead: [{ dagExhausted: true }]
  ```

  `newIteration` compares the prior session's iteration with this one, not
  the launch count. `scope` is `goal` or `epic`; `parity` is `odd` or `even`.
  `reason` matches an architecture launch reason below. `reviewer` selects a
  plan-review alias. For `techlead`, `dagExhausted` covers natural completion
  and the case where work remains but none is dispatchable. `origin` can
  select one record source (`boundary`, `wave-end`, `forced`, `item-reject`
  or `execution-review`). Forced and in-flight checks are not DAG exhaustion.
  The shipped rules restart architect-flow agents except pack preparers on
  iteration changes; a brief consult (reason `consult`) continues the
  architect's compacted session. `subarchitect` is scoped per epic; `pm`
  controls plan derivation. A return to the plan owner can continue its
  current session. Task steps use `followUp` instead.
- `executionReview` says when the tech lead reviews the execution while tasks
  run. Events since his last look add up, and at `at` he is called: a task flow
  that merged or finished (`ended`), one that parked or did not land
  (`parked`), an upscope or a concern passed to him (`raised`), the last open
  task of a milestone (`milestone`), a PM turn that derived tasks from a new
  plan (`derived`). Shipped:
  `{ at: 20, ended: 1, parked: 4, raised: 2, milestone: 5, derived: 0 }`. Raise
  `at` for fewer looks. With `at: 0`, or without the block, only what blocks
  other work, or what nothing else can start without, calls him. What he does
  is in [kernel.md](kernel.md#boundary-parks-and-concern-judgment).
- `architecture.flows` holds one step list per launch reason (`initial`,
  `concerns`, `iteration-done`, `steer`, `relaunch`, `consult`); a reason no
  list names runs the `initial` flow, and the flow completes before the PM
  derives tasks. `consult` is a brief consult the tech lead called for; the
  shipped flow for it runs only the architect and the PM.
  Built-in ids `architect`, `planreview` and `pm` run the kernel's stages and
  take no prompt, alias or repair fields; any other id runs one agent turn and
  must name `prompt` and `alias`. Each alias in `reviewers` gets its own
  read-only plan-review turn; `architectReturn: on-technical-concerns` gives
  technical findings one `planReturn` architect turn that edits the plan and
  marks them, and `never` carries the findings to the next architect's pack
  instead. Findings never block the iteration. `preparesPack: true` marks the
  flow's pack-preparing step, which replaces the boundary's `packprep` turn
  for that flow. `session: architect` on a custom step after the architect
  continues the architect's session in a turn of its own and defers the
  architect's compaction to the last such step, or to the flow's exit when the
  consult aborts before that step settles; a post-architect step's numbered
  `planReview` technical findings (tagged with the step id) drive the
  architect return before `pm` whether or not the flow names `planreview`, and
  join the plan review's findings when it does; a step with no technical
  findings adds nothing.
- By default `review-code` and `review-delivery` run in fresh sessions before
  planning, including the first consult. They compare the existing project with
  the goal, then use available epic plans, summaries and concerns on later
  passes. Reports live in `iterations/<n>/reviews/` under the goal. To add a
  specialist or a second pass on a report, insert a step before `architect` with
  a unique id, prompt and alias. Name its own Markdown file and include
  `review/before-architect` and `definitions/before-architect` as in
  `review-code`. Steps run in list order, so a later prompt can critique
  an earlier file. Remove any or all review steps to leave those checks
  to the architect. Pre-architect review steps run on the shared
  `pre-architect-review` alias by default; each names its own role
  (`codereviewer`, `deliveryreviewer`, and the self-improve overlay's
  `statusreviewer`, `codebasereviewer`) which a run config can bind
  individually via `aliases.<role>`.
- `pm.steps` must name exactly one `derive`, which takes no turn fields; any
  other id runs one agent turn and must name `prompt` and `alias`.
- `hierarchy.depth` is 2 (the default: one subarchitect per epic, with the live
  `plan.md` register) or 1 (the opt-out: a single architect); `subarchitect` names the per-epic
  turn. Every architect involvement drains the whole goal. See
  [kernel.md](kernel.md#hierarchy) for the boundary passes.
- `ingestion` names the goal-start sequence: `branch` first, exactly one
  `front`, then configured agent steps such as the shipped `infra` (gate
  discovery and status) and `scout` (`when: [bigger]`); `when` cannot appear
  ahead of `front`. A bigger goal's unannotated intent gets one intent-agent
  turn before those agent steps: a bigger goal whose intent has no
  `[[Slug]]` annotation, or a heading section with prose beside an annotated
  sibling, triggers it, its note names those headings, and the intent agent
  adds them in place without changing the intent's wording, so the
  architect's per-slug `delivery-status.md` rows validate against the intent.
  Any other id runs one agent turn with its `prompt` on its `alias`
  (default `pm`) and must name a `prompt`;
  `deliverable` names what the turn produces.
- `reminders` (default 1) bounds missing-outcome reminders; `repairPrompt`
  names the default missing-outcome template; `promptsDir` names the process
  layer's prompt overlay directory, repo-relative like the run layer's (see
  [Prompt overrides and the dry run](#prompt-overrides-and-the-dry-run));
  `sagaTaskCount` (default 20) is the task count past
  which the architect prompt reminds him to weigh a saga.
- `presets` defines named calibration criteria appended to the shared
  calibration contract; the run layer's `preset` selects one.
- `recordsGrant` names step ids whose launch folders and prompts may name the
  kernel records root; every other turn gets it withheld. The package default
  grants the launch `digest` scout; a list replaces it, so restate `digest`
  when overriding. A step outside the grant also gets a launch folder and
  prompt that never name the records root: its outcome path is inside the
  launch folder, and the kernel copies the delivered outcome into the turn's
  record.

## Run layer — `.factory/run.yaml` or `--run-config` [[RunLayerConfig]]

Transient: model aliases, harness bindings, limits and the roots for this
launch. `--run-config <file>` and `FACTORY_RUN_CONFIG` override the default
`<repo>/.factory/run.yaml`.

```yaml
extends: base.yaml                                   # paths resolve from this file
aliases:
  architect: { harness: omp, model: anthropic/claude-opus-5-6, effort: xhigh, fallbacks: [{ model: anthropic/claude-sonnet-5-6, effort: high }] }
  implementer: { harness: opencode, model: opencode/deepseek-v4.1-flash-free }
  implementer-b: { harness: omp, model: opencode-go/deepseek-v4.1-flash, effort: max }
harnesses:                                           # each builds on its harness profile
  opencode:
    semaphore: opencode                              # this harness's own live sessions
  omp:
    config: { settings: { content: { defaultThinkingLevel: low } } }
semaphores:
  - { name: all-turns, max: 3 }
  - { name: opencode-go, max: 2 }
  - { name: opencode, max: 2 }
limits:
  overallSemaphore: all-turns
  iterations: 1
  iterationUsd: 5
sessions: { dir: ~/.local/share/factory/sessions, keepRuns: 5, retention: short, acpxRetentionHours: 48 }
records: { dir: ~/.local/share/factory/records }
quota: { resetMinutes: 300, maxResetMinutes: 1440, perSubscription: { opencode-go: 60 } }
worktreeRoot: ~/.local/share/factory/worktrees
promptsDir: ~/.local/share/factory/prompts        # run-layer prompt overlays
lsp: true
dashboard: { enabled: true, host: 127.0.0.1, portMin: 4340, portMax: 4399 }  # dashboard bind; see below
reports: { everyMinutes: 30, troubleMinutes: 5 }  # dated reports; see below
priceIds: { opencode/beam-free: reflection/beam-1.0-501b-a23b }
sandbox:
  binary: /usr/bin/bwrap
  args:
    - --ro-bind
    - /
    - /
    - --dev
    - /dev
    - --proc
    - /proc
    - --unshare-all
    - --share-net
    - --die-with-parent
    - --bind
    - /home/operator/.local/share/factory/worktrees
    - /home/operator/.local/share/factory/worktrees
```

- `extends` composes from a base; the path resolves from the file that names
  it, objects merge key by key, arrays replace (`semaphores` accumulate, so a
  child inherits its base's declarations), and `null` removes an inherited
  key. A missing base and a cycle are refused by name.
- An alias may carry `effort`, `fallbacks` (infrastructure stops and provider
  refusals: quota, crash, refusal), `escalateTo` (PM ladder) and
  `timeouts`; a fallback may name another alias. Every turn is bounded by
  three silence tiers — `responseMs` (no output from acpx at all, or no reply
  to a silence probe, 5m), `noProgressMs` (no frame between frames, 20m) and
  `abortMs` (the whole turn, 6h); a timeout stop names the tier that ended it.
  An agent that cannot answer, because it takes no steering or sits in a tool
  call, may stay silent for three `noProgressMs` windows in a row; any output
  restarts the count. A flow step may declare its own `timeouts` in
  `process.yaml`; alias bounds override the step's per tier, and
  `limits.timeouts` in `run.yaml` overrides both. The legacy
  `idleMs`/`wallMs` spellings still parse as `noProgressMs`/`abortMs`. A role's
  fallback chain walks the subscriptions whose roles fit it; architecture is
  the exception and falls back only within its own subscription.
- `escalateTo` names the PM's next rung: an unusable PM turn gets a fresh retry
  on the same alias, and after two failed turns the ladder climbs to the
  escalation alias, which may stop with one question for the architect. The
  untouched task graph is validated before the first rung, so a finding the
  graph already raised fails no rung; without `escalateTo` the iteration blocks
  with every rung in the summary.
- A fallback tier either names its own model, harness, effort and quota pool,
  or names another alias (`{ alias: backup }`) and reuses that alias's ladder,
  each tier keeping its own pool. A tier that changes the primary's harness or
  model cannot inherit the alias's subscription: it names its own
  `subscription`, sets `sharesPool: true`, or keys its pool as `harness+model`.
  A turn that lands on a tier keeps the launch on it; admission remembers the
  chosen leg by identity rather than position, so a chain reordered by a pool
  latching in between still runs that leg, and a turn whose admitted leg itself
  latched moves to the next live leg after it.
- `harnesses.<id>` builds on a harness profile (see [Harness profiles](#harness-profiles)) and may override any of its keys; an alias on a profiled harness needs no entry at all. Every harness runs through acpx: `binary` names the acpx executable (absent: PATH, else `bunx acpx@latest`), and `acpx.agent` the agent it drives — with `raw: true`, the command itself. `options` takes only `args`, `env` and `envAppend`; harness settings go in a config file under `config`. With `raw: true`, Linux and macOS pass `--agent <command>` to acpx. On Windows, where acpx refuses raw `--agent` strings, the entry runs from a factory-owned acpx home under `~/.local/share/factory/acpx-homes/<hash>` whose `.acpx/config.json` adds that agent to the user's own config, without touching `~/.acpx` or the task worktree, and a launcher restores `USERPROFILE` for the agent. Pre-flight refuses an `args` that is not a string array, an `env` that is not a string-to-string map, an `envAppend` that is not a string-to-string-array map, and any other `options` key. `{cwd}` in `env` or `envAppend` values expands to the turn's absolute directory. `env` overwrites a variable; `envAppend` appends its resolved entries to the variable's inherited or `env`-configured value with the platform path delimiter and de-duplicates them; an appended path containing that delimiter is refused. On Windows variable names fold case-insensitively, so inherited, explicit and appended spellings of one name produce one effective child entry (explicit wins over inherited, then append applies). Scratch probes omit `{cwd}` entries from both maps. An acpx harness entry may omit `compaction`:
  it defaults to on when `acpx.compact: true`, and otherwise defaults to off
  with the refusal recorded. Its `enabled` flag overrides that default;
  disabling requires a `reason`, and enabling compaction for an unverified
  acpx agent requires a `reason` as well. A partial policy (for example
  only `command`) inherits `enabled` from that default. `command` replaces the
  agent's `/compact` command and is acpx-only: it is a schema error on an
  entry without an `acpx` binding. `reviewIterations: [1, 2]` limits review
  compaction to those 1-based rounds, and an entry without an `acpx` binding
  must declare `compaction` with `enabled`. `sessions.retention` is the provider cache TTL
  (`auto|short|long|none`, required in a declared `sessions` block); only
  `short`/`long` give a hot window, so `auto` and `none` do not
  compact. `sessions.acpxRetentionHours` (default 48) prunes global
  `~/.acpx/sessions` artifacts and the factory-owned homes' session stores
  under `~/.local/share/factory/acpx-homes` older than that many hours when
  a launch starts, keeping live or recently touched sessions, and removes
  unused homes. Complete run-config
  examples live in the factory repository's own run configs.
- `lsp: true` enables artifact diagnostics where the harness supports them.
  Launch writes every kernel schema and one harness-agnostic LSP config
  into the goal's artifact folder (`.factory/artifacts/<goal>/schemas/` and
  `.factory/artifacts/<goal>/lsp.json`), using a portable
  launcher script run by Bun: it prefers a provisioned
  `yaml-language-server` (PATH or the pinned local package) and otherwise
  runs `bun x --bun yaml-language-server@2.0.0 --stdio` in the inherited
  environment; pre-flight warns when `bun` is not on PATH. A harness config file
  with an `lsp` block receives those servers under its `at` key; one with a `path` is installed into each
  turn's cwd, added to the clone's `.git/info/exclude` and never committed, and only while `lsp` is on.
  The root install supplies the local `tsc`, biome and server binaries used
  for repo LSP. The config maps YAML artifacts (`outcome.yaml`, `outcome/*.yaml`, declared
  outcome paths, hold files, `class.yaml`) to their schemas and sends task files to a bundled frontmatter
  server, because a YAML server would parse a task's Markdown body as a second
  document. Artifact schema fileMatch globs are canonical
  file-URI forward-slash paths (lower-case drive/UNC authority, `#`/`?`
  percent-escaped, literal glob metacharacters escaped while intentional
  `**`/`*` suffixes stay wildcards), and a schema path containing `#` is
  emitted as a `file:` URI; the frontmatter server decodes file URIs with the
  platform API (including Windows drive and UNC paths). A harness whose profile declares no such file
  ignores the flag and keeps the validation command; the shipped omp profile declares one.
- `reports`: a running launch writes a dated Markdown report into the goal's
  `reports/` folder every `everyMinutes` (default 30), also while a turn runs,
  and sooner after trouble — a park, a red gate, a merge conflict or failed
  merge, an infrastructure fault, a CI/CD concern — once `troubleMinutes`
  (default 5) have passed since the last report. A launch that ends with
  unreported trouble writes it at once. `agentEveryMinutes` switches on the
  report agent, off by default: it writes `<time>-agent.md` beside them on that
  interval, on the `report` role (the `pm` alias when `report` is not defined).
  `push.mechanical` and `push.agent` each configure delivery for their series:
  `command` runs a shell command with the rendered template on stdin (the saved
  file is in `FACTORY_REPORT_FILE`, beside `FACTORY_REPORT_KIND`,
  `FACTORY_REPORT_NAME`, `FACTORY_REPORT_PATH` and `FACTORY_REPORT_AT`); `url`
  receives a POST of the rendered template, with optional `headers`;
  `template` is a Liquid template over `report`, `kind`, `name`, `path`, `file`
  and `at` (default `{{ report }}`). In any target string, `${NAME}` reads a
  value from the environment (so credentials stay out of config), and those
  values are redacted from delivery errors. A failed push is logged and the
  saved report stays; report history is on the dashboard's Reports page.
- `dashboard`: `factory run` starts the dashboard server beside the launch unless
  `enabled: false`; `factory dashboard <goal>` serves the same server on demand.
  `host` is the bind address (`127.0.0.1` by default) and `portMin`–`portMax`
  (`4340`–`4399`) is the range a free port is picked from. On Windows over WSL
  keep the loopback default: Windows reaches the WSL server at `127.0.0.1`
  through WSL's localhost forwarding, and `0.0.0.0` also works there because the
  goal folder's `dashboard-open.html` names the loopback address first. To open
  the dashboard from another machine, bind `0.0.0.0` (or the machine's LAN
  address, e.g. `192.168.1.5`, or `::` for IPv6) and allow the port through the
  firewall; with a wildcard bind `dashboard-open.html` lists the loopback
  address first and the machine's address after it, each carrying the access
  token, while an explicit LAN address names only itself. A multi-address
  `dashboard-open.html` shows links instead of auto-redirecting.
- `limits`: `iterations` (default 1; top-architect passes only),
  `overallSemaphore`, `scriptSemaphore`, `planCheckRounds` (default 2), `resumeRepairTurns` (default 2; PM repair turns a resume with an unreadable artifact may spend before the launch stops `launch-bound`),
  `parkAmends`, `turns`, `wallMinutes`, `usd`,
  `iterationUsd`, `subscriptionUse`, `iterationSubscriptionUse`, `turnMinutes`, `iterationMinutes`,
  `infraRetrySeconds` (at least 0.001; also sets the non-quota tier recovery cooldown), `infraWaitSeconds` (total seconds one launch may spend waiting out infrastructure outages across all wait-and-retry pauses; default 600), `steerDebounceSeconds` (also times the PM's mid-iteration concern-disposition turns), `minTmpFreeBytes`. One PM concern-disposition turn lists one batch of unmarked concerns and debts (blocking first, then oldest) with the count left for later turns; a listed item left unjudged stays open for the next turn, and the turn's validated marks and stall routes stand.
  `onInfra` (`wait-and-retry` default, or `stop`) and `stopFile` (default
  `<goal>/STOP`) configure launch infra handling and the graceful stop file. An
  outage is a harness-reported quota, rate, network, auth or unavailable stop,
  or a readiness timeout (the harness never became ready): in `wait-and-retry`
  mode every orchestration step (tech lead and its PM, plan review, pack
  preparer, intent carry, epic tech lead, steward, front) waits out the infra
  pause and reruns the same turn, so the step's result is the rerun's; a step
  that never ran keeps its infra record and ends the launch resumably instead
  of recording done. Past `infraWaitSeconds` of total infra waiting per launch,
  the launch ends resumably with one operator message. A deterministic kernel exception in dispatch or
  launch recovery is not wait-retried (the crash bound and the `infra-repeat`
  park are gone); it goes to the infra agent once with evidence — red parks the
  task blocked in dispatch while launch recovery stops resumably, a prescribed
  retry reseeds/reloads and retries once (in recovery it reruns recovery),
  anything else stops the launch resumably. `wallMinutes` bounds the launch
  wall only; `iterationMinutes` is the optional per-iteration wall bound.
- `slowFastGate` sets the per-launch slow/fast mode: `mode` is `off`, `steer`
  or `separate`, or a list of them that rotates so each launch takes the entry
  after the last recorded one (each mode once); `slow.prompt` is the slow tier's prompt; `maxSeparateIterations` (default 3) caps how many iterations an open tester concern holds non-fix work in `separate`, after which the hold lifts and an architect concern is raised. A task fixing any one of the holding concerns is exempt from every separate hold, so two independent reds each let their matching fix run while unrelated work stays held. A failing-gate concern keeps its hold across architect turns (its pack line stands only once the PM forwards it) and is not disposed there; a PM hold close with a reason dismisses it and lifts its hold until the gate's next green goal-head run ends the close (a red after that green reopens the concern and re-holds non-fix work), while a fix's merge or the cap lifts only the hold. A task names the concerns it fixes with `fixes: [<concern id>]`; a tester concern id is its failing gate plus test identity (the gate script when the report names no test identities), cited from the brief. Each
  launch writes its resolved mode as a `slow-fast-mode` record. Absent, the
  mode is `off` and nothing is recorded.
- `limits.iterationUsd` drains dispatch once the iteration's priced spend
  reaches it: no new task starts, started tasks finish their remaining steps
  and merge, and the summary records the cause and how many turns the brake
  could not price.
- `limits.subscriptionUse` caps one launch's subscription-backed agent calls
  and `limits.iterationSubscriptionUse` caps one iteration's, counted the same
  way across fallback attempts; reaching the iteration cap drains dispatch
  like the USD brake, and the next iteration starts with a fresh count.
- `limits.parkAmends` (default 1) bounds how many times one parked slug may be
  amended in a single iteration; the PM's stall brief lists the amends already
  spent (`amends: <used> of <limit>`), and at the limit the park must be
  replaced, split, cancelled or left for the architect. The PM prompt's
  validate command names the launch's run config, so the PM's own turn-end
  check reads the same bound.
- `semaphores`: named semaphores bound what runs at once. Each layer declares the
  ones it owns as `{ name, max, tier?, backpressure? }` (`semaphores` in `.factory/repo.yaml`, the
  process config and the run config); names are global, so any layer references
  another's and a name declared twice must agree on its `max`; a name declared
  twice in one layer (the run chain included) is an error, so each file
  declares only what it adds. A gate holds the names in its `semaphores` list
  for its whole command; a flow step's turns hold the names in its
  `semaphores` list around their harness calls, a harness entry holds the name
  in its `semaphore`, and an alias drawing on a subscription
  holds that subscription's semaphore, implicit max 1 unless a semaphore with that name is declared. A turn whose
  step, subscription and harness name one semaphore still takes one count;
  dispatch admits a turn whose fallback-chain tier has every semaphore free and
  falls back to the next tier when one is taken. `limits.overallSemaphore` names the semaphore every dispatch-admitted agent turn holds around its harness calls; `limits.scriptSemaphore` names the semaphore script-only turns hold, defaulting to an implicit `script` semaphore (max 8) when unset and undeclared, so existing configs keep working. Script-only turns—gates/checks, merges, commits, sync/base-advance/cut-gates and settlement—hold only the script semaphore and never the agentic step, harness, subscription or overall counts. `tier` is a non-negative integer defaulting to 0 for turns and 5 for gates/scripts; nested requests may add only strictly lower tiers, and a request spanning tiers stays all or nothing. A declaration may add `backpressure`, a list of rules `{ target, triggerAt, releaseAt, limit? }`: a non-empty target other than its owner, `triggerAt` at least 1, `releaseAt` at least 0 and strictly lower than `triggerAt`, an optional positive `limit` defaulting to 1, and no target repeated within one declaration. While the declaring semaphore has at least `triggerAt` waiters queued, new starts on `target` are capped at the lowest active `limit` (never below 1), and pressure stays on until that queue falls to `releaseAt` or fewer; running holders are never stopped. A reference (including a backpressure target) to an undeclared explicit name, two layers declaring one name with different maxes or differing explicit tiers, or differing rules for one target, a backpressure cycle, or a backpressure path that lets a gate wait for turn capacity (turns may wait for gate capacity) is a pre-flight finding. A gate holding a semaphore exports `FACTORY_GATE_CPUS`
  (host cores divided by the largest `max` it holds, floored at one), the tests
  runner caps it at 12 for its sweep and retry, and a gate holding none clears any
  inherited value.
- `quota`: a quota stop's pool is latched until the provider-stated reset
  (capped by `maxResetMinutes`) when stated; without one it is probed at growing
  intervals, one minute first and doubling on each inconclusive probe up to the
  pool's `perSubscription` interval (else `resetMinutes`, default 300). The
  latches live in `<sessions.dir>/quota-pools.yaml`, outside every goal
  directory, so another goal on this machine skips the same pool; the latch is
  visible in memory before the store write. The growth lives beside them in
  `<sessions.dir>/quota-probes.yaml` so the older build reading the pool file
  strictly still loads it; writers merge under a lock so two kernels keep both
  entries. A pool whose interval passes is probed once; a serving probe frees
  it and clears growth, a quota stop again latches, and an inconclusive probe
  latches the next grown wait. A quota stop is final for the pool: a stated
  wait inside the retry window (`maxDelayMs`, 8 s) sleeps in full and
  retries once, and a stop naming no wait or one beyond the window latches
  at once after one call. An alias whose every tier is exhausted makes no
  call and defers its work under a cause naming the dead pools and their
  reset times.
- `prices` maps a model id to USD per million tokens: `input`, `cachedInput`,
  `output` and `reasoning`, all four required. A turn costs its harness's
  non-zero figure, else the table's row; every agent record also carries the
  table-only list-price equivalent (for subscriptions that under-report) and
  the original harness figure. A model absent from the table is unpriced —
  unknown, never `$0`; a free model is a known `$0` only through an explicit
  all-zero entry; a turn whose harness returns no token counters records zero
  counters with `tokensReported: false`, so replay reads it as unreported rather
  than a measured zero and keeps the turn unpriced even with a table entry. Matching drops a
  provider segment the harness adds, an effort suffix the run aliases name, and a
  free-tier spelling; a bare model name also matches a row by its suffix, and
  `priceIds` maps a harness id to the exact row when matching cannot resolve, so
  a stale mapping stays unpriced. A resumed turn whose harness did not split
  the cache prices its input at the cached rate, the unreported split being the
  cached prefix.
- `sandbox` names one process wrapper for every child a launch starts
  (`binary`, plus `args` passed verbatim before `--`): `git`, setup and gate
  commands, harness processes and pre-flight probes. Pre-flight checks its
  binary; the wrapper is opaque to the kernel, which adds no mounts, masks or
  records grant. A run without the block behaves as before; see
  [sandbox.md](sandbox.md) for the paths the wrapper must bind.
- `worktreeRoot` defaults to `../.factory-worktrees/<repo-id>` beside the
  checkout; `sessions.dir` defaults to `<worktreeRoot>/.sessions`; `records.dir`
  defaults to `<worktreeRoot>/.records`. A `worktreeRoot` inside the repo or unwritable refuses launch;
  findings for `sessions.dir` and `records.dir` warn, and `records.dir` must
  stay outside the repo and the goal and artifact trees.
- `promptsDir` names the run layer's prompt overlay directory. Every layer
  mirrors the prompts tree (`top/initial/`, `top/messages/`, `include/`); top
  prompts keep bare names in config, and lookup is per file, most specific
  first: run `promptsDir`, `<repo>/.factory/prompts`, process `promptsDir`,
  shipped `prompts/`. Relative paths resolve from the repo root. Within their
  layers, process `calibration` text replaces `include/rules/calibration` and
  repo `codingRules` replaces `include/rules/clean-code`. An active preset is a
  run-layer addendum appending to the calibration.
- Every child inherits the factory process's full environment by operator decision — gates and harness turns included — so provider keys reach gate and harness children. There is no environment allowlist or scrubbing; a caller that must keep a name out of one child deletes it explicitly, and explicit `env` values (an acpx entry's `options.env` included) win over the inherited ones.
- `portability: [{ from, to }]` declares harness edges a session may resume
  across. A harness's subagent model is its own setting, in its config file.

## Harness profiles [[HarnessProfiles]]

Every harness runs through acpx; what sets one apart is its profile, a partial
`harnesses.<id>` entry. The package ships one per known harness in
`config/harness/<name>.yaml`; `.factory/harness/<name>.yaml` in the repo
overlays it, and the run config's entry overlays both (objects merge key by
key, lists replace, `null` removes a key). An entry names its profile with
`profile`; absent, the harness id names it, unless the entry binds its own
`acpx.agent`. Only an explicit name must exist. acpx and the ACP adapters the
shipped profiles name are dependencies of the plugin; an adapter that is not
installed runs from its latest release through `bun x`, by its npm name in
`acpx.packages`.

A profile binds the agent and how to read it:

```yaml
acpx:
  agent: myagent acp                 # with raw: true, the command acpx runs
  raw: true
  compact: true                      # the agent takes `/compact`
  effort: { configId: effort }       # ACP config option that sets effort
  usage: { cache: true }
options:
  args: [--approve-all]
```

Adding a harness is adding one such file and naming its id in an alias; no
code changes.

`config` declares the harness's own config files as opaque data, written at
launch. Without `path` the file lives in the factory state directory and
reaches the harness as `{config.<name>}` in `acpx.agent`, `options.args` or
`options.env`; with `path` it is installed in the turn's cwd and git-ignored.
`{retention}` in the content becomes `sessions.retention`, and an `lsp` block
adds the artifact language servers while the run sets `lsp: true`:

```yaml
acpx:
  agent: myagent acp --config {config.settings}
config:
  settings:
    format: yaml
    content: { cacheRetention: "{retention}", subagentModel: provider/cheap-model }
```

The shipped omp profile turns off omp's built-in reviewer and
security-reviewer agents there, because review is a step of the factory's own
flow. A run config adds to that file's content without restating it:
`harnesses.omp.config.settings.content`.

`compaction.verdict` tells a sent `/compact` that really compacted from one
that did not. The ACP compaction event is proof on its own; else the reply is
matched line by line: `done` (optional `before`/`after` named groups carry the
token counts, and a count that did not shrink is a failure), `noop` (nothing
to compact; the session stays) and `failed`. Where the harness reports its
context size, the next turn's must be smaller. `silent: true` marks a harness
that compacts without saying so: its session counts as compacted only when that
size proves it.

```yaml
compaction:
  verdict:
    done: '^Compacted\. Tokens: (?<before>[\d,]+) -> (?<after>[\d,]+)'
    noop: '^Nothing to compact'
```

`acpx.aliases` lets a leg name one of the harness's own model roles. Pre-flight
runs `known.command`, reads the names at `known.at`, refuses a name the harness
does not list (an unknown one may silently serve the default model), and
resolves a listed one to the concrete model it starts on, which turns, records
and prices then use:

```yaml
acpx:
  aliases:
    prefix: "@"
    args: [--model, "{model}"]
    known: { command: [myagent, roles, --json], at: roles }
# run config: implementer: { harness: myagent, model: "@task" }
```

[[MidTurnSteering]] Mid-turn steering goes through `acpx steer` for every harness: it carries the
silence probe and an operator steer into the running PM turn. An agent that
cannot be steered counts as unprobeable, and so does one inside a tool call
unless its profile says `answersDuringTools: true`. The factory passes no tool
list; a harness runs with its own tools, plus the artifact LSP.
Verified behaviour per harness is in `acpx-verify.md` of the source repository.

## Prompt overrides and the dry run [[PromptOverridesAndDryRun]]

Every layer mirrors the prompts tree: top prompts live at
`top/initial/<name>.md` and `top/messages/<name>.md`, shared partials under
`include/`. Config names top prompts bare (`implementer`), and a name in both
`top/initial/` and `top/messages/` of one layer is an error.

Every turn ask is assembled as a launch folder: the role render is the
instruction (its prepared evidence values written as files under the folder
and referenced by absolute path), and the overlayable
`top/messages/launch-folder.md` block appended after it names the folder,
manifest, outcome and validation command. For a step outside `recordsGrant`
the kernel writes no records-root path into the folder or block (in text
agents wrote, only the literal absolute root is replaced); the turn writes
its outcome inside the launch folder. The instruction templates overlay per
file like any other template.

A resumed turn's block also links a diff file for each file the agent reads by
path (intent, plans, task file) that changed since the last launch delivered to
the same owner. The kernel records that baseline under the goal's records
directory once the harness reports the prompt delivered, so a deleted launch
folder or an interrupted launch loses no change. An overlay of
`launch-folder.md` renders the links from `changed_refs`.

A prompt fragment resolves per file, most specific first:

1. The run layer's `promptsDir`, resolved from the repo root. An active run
   preset's `calibration` (when non-empty) appends to the calibration
   resolved from all four layers, so the shared contract is written once and
   the preset adds only its criteria.
2. `<repo>/.factory/prompts` — the automatic shadow directory; it needs no
   config, so shadowing one template never requires a process override. The
   repo's `codingRules` text replaces `include/rules/clean-code` within this
   layer.
3. The process config's `promptsDir`, resolved from the repo root. Its
   `calibration` text replaces `include/rules/calibration` within this layer.
4. The shipped `prompts/` directory in the package.

Within a layer, declared text beats a same-named file; across layers, a higher
layer's file beats a lower layer's declared text; the run preset's calibration
appends to the resolved text instead of competing with it.

A fragment absent from a more specific layer falls through to the next, so a
repo may shadow `top/initial/implementer.md`, a shared partial such as
`include/outcome/contract.md`, or `include/rules/calibration.md` and inherit the rest.
`{% include %}` resolves under each layer's `include/`, so a shadow may include
a shipped partial.

A `<template>.addendum.md` stacks at or above the base layer that supplies the
template, inserted at the `{% addendum %}` marker or at the end when the
template has none. A full mirrored file replaces the template and drops lower
addenda. For example, `.factory/prompts/include/rules/clean-code.addendum.md`
adds repo rules without replacing clean code.

`factory unpack [--repo <path>] [--force] [--prompts-only|--config-only]`
writes the shipped default process config to `<repo>/.factory/process.yaml`
and the shipped prompts tree to `<repo>/.factory/prompts/` (mirrored paths);
existing files are skipped unless `--force`, and `--prompts-only` or
`--config-only` limits the copy to one tree. Unpacked files shadow shipped
ones, so re-diff after upgrading; delete a file to fall back to the shipped
default.

`factory prompts --dry-run` renders every prompt the loaded config names with
representative turn values — flows, boundary turns, the architecture flow, the
hierarchy consult, repair asks and follow-ups — and launches nothing. Turn prompts (step/turn-owned prompts, their repair and unfinished asks, the
process repair default and top/resumed variants) render as the agent-visible
ask: the role instruction with prepared file path references plus the
launch-folder block and its prepared file bodies, with no launch folder
written to disk. Message templates, partials and the subagent definition
render as their effective raw template. The launch-folder block also renders
on its own, so overlays of it are inspectable.
Without `--out` it prints each render to stdout; with `--out` it writes one
`<name>.md` per render under that directory. The dry run loads the three config
layers, so `--run-config` selects the aliases and preset its renders use. Run it
after changing a shadow, `calibration` or `codingRules` to see the exact text
before a launch:

```bash run-factory-config-guide
bun bin/factory.ts prompts --dry-run --repo "$REPO"
bun bin/factory.ts prompts --dry-run --repo "$REPO" --out "$REPO/.factory/prompt-renders"
```

## Pre-flight [[LaunchPreFlight]]

`run` resolves every alias and fallback through its harness and checks the
model list, effort level, auth, binaries, base branch, the writable worktree root outside
the repo, the free space on `TMPDIR` (`limits.minTmpFreeBytes`, default 2 GiB) and
the base gates. Pre-flight refuses before any session or lock is written only
when a role the effective flow needs has every leg confirmed unusable — an
unregistered harness, a missing executable, an unlisted model, an unsupported
effort level or a logged-out credential across the whole ladder — naming the
role; or when a needed file cannot be read (including an unrenderable prompt
an active step needs) or a launch prerequisite fails (a missing base branch, an
unwritable `worktreeRoot`, a missing sandbox binary, or insufficient `TMPDIR` headroom,
where exit 1 names the directory, the free bytes and `operator: purge <tmpdir>`).
Everything else is a warning listed in the launch log, the pre-flight record and
`factory status`, and the launch proceeds: unknown config keys are ignored
with a warning, dead legs behind a live one warn, unused aliases and dead
alternates or escalations warn, uncertain probe errors and timeouts warn,
missing optional tools warn, and a step switched off by config needs nothing. A gate minimum that is only currently unavailable, a `sessions.dir`/`records.dir` root finding, same-repo artifacts with a multi-repo backend, an unconfigured task type and an unused legacy flow's roles warn too. A missing
required alias or unresolved role in an active flow blocks, while an inactive
flow's warns.
Effort and model alias checks feed the leg verdicts: `effort` must be a level
the harness probe reports for that model (a model that reports no effort
negotiates none, so a configured level makes that leg unusable while an absent
one leaves the model default), and a model alias (`acpx.aliases`) must be one
the harness lists and resolves to the concrete model it starts, with effort,
auth, records and prices then using that model. Auth is probed per configured
leg by opening a session with its model; no prompt is sent. A probe that fails
or times out proves neither and warns; turn-time fallback handles a dead leg.

See [SKILL.md](SKILL.md) for the run walkthrough and [kernel.md](kernel.md) for
what the commands do.

## Validating a run config [[ValidatingRunConfig]]

`factory validate --run-config <file>` is the operator's check for a real run
config (and for the repo and process files beside it). A run file named
`run.yaml` also validates positionally; any other name needs the flag, as in
`factory validate --run-config custom-run.yaml`. That flag
also selects the run layer when a repo or process file is the positional
file. One call takes several files and exits 1 if any has a blocking finding. It never launches a harness:
no process is spawned, no model list is probed, no pool is called. It loads
the three layers exactly as a launch would and reports, naming the owning
file and key:

- every alias the process layer requires (boundary entries, architecture
  reviewers and steps, PM and task-flow steps, non-built-in ingestion
  steps, trouble-target steps, alternates, escalations and different-model
  follow-ups) that the run layer does not define; a missing
  active reference blocks, an inactive flow's warns; a role with neither a
  run entry nor a declared default fails;
- every task type that names a flow or a kernel outcome schema the process
  layer does not define, and every follow-up declared on the trivial flow,
  which never follows up;
- every semaphore reference (`limits.overallSemaphore`, `limits.scriptSemaphore`, `harnesses.<id>.semaphore`,
  `gates.<id>.semaphores`, `flows.<flow>.steps.<id>.semaphores`) or backpressure
  target that no layer declares; two layers declaring one semaphore name with
  different maxes or differing explicit tiers, or differing backpressure rules for one target; backpressure
  cycles; and backpressure paths that let a gate wait for turn capacity;
- every fallback tier that changes the primary without naming its subscription
  pool or `sharesPool`, and a `sharesPool` with no alias subscription to share;
- every leg of an alias drawing on one quota pool (a quota stop takes the whole
  ladder down);
- `aliases.<name>.escalateTo` and `aliases.<name>.fallbacks[<n>].alias` that
  name a run-config alias that does not exist, and escalation and fallback
  chains that cycle;
- an alias or explicit fallback tier on a harness the launch
  does not register;
- a `portability` edge whose endpoint no harness registers;
- malformed acpx `options.args`/`options.env`/`options.envAppend`, and any
  other `options` key;
- a harness `profile` that names no profile file, and a config file nothing
  names as `{config.<name>}` and that has no `path`;
- every executable a registered harness declares (a harness entry's `binary`,
  a raw acpx `agent`, the artifact YAML server) that is not executable; a bare
  alias or fallback harness with no declaration is the registration
  finding, not a missing executable;
- a `worktreeRoot` inside the repository or not writable (blocking), and
  `sessions.dir`/`records.dir` root findings (warnings).

Blocking findings are those that leave a needed role with no usable leg (including a malformed acpx option shape on a harness a needed alias uses) or a needed file unreadable, or a missing required alias or role reference in an active flow; the remaining non-model findings (unknown acpx option keys and problems on entries no needed alias uses included) print as warnings and do not fail the command.

A scratch run file outside a repo is checked against the process defaults and
an optional `--repo` fallback; a file inside a repo is checked against that
repo's process override. A scratch file has no repository roots to judge, so
those checks need a repo file or `--repo`. The checks are the launch
pre-flight's non-model list; the pre-flight also does the live checks (model
lists, effort probe, base branch, base gates), while this command launches
nothing and probes no model. As at launch, prompt-contract and other warning findings print as warnings and do not fail.
