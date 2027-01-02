# Kernel

The kernel is the script around the agents. Agents produce schema-bound
outcomes; the kernel reads those outcomes and performs the fixed transitions —
it owns task state, worktrees, gates, merges, records and status. The fixed
surface is the schema set (`factory schemas`), not a config key.

## Commands

Run from the plugin directory; `--repo` is the target checkout.

```bash
bun bin/factory.ts init      --repo <path> --goal <name> [--intent <file>]
bun bin/factory.ts run       --repo <path> --goal <name> [--run-config <file>] [--iterations N]
                             [--plan-check-rounds N] [--wall-minutes M] [--usd N]
                             [--subscription-use N] [--on-infra stop|wait-and-retry]
                             [--stop-file <path>]
bun bin/factory.ts canary    --repo <path> <harness/model> [--bigger]
bun bin/factory.ts status    --repo <path> --goal <name> [--run-config <file>]
                             [--json | --yaml]
bun bin/factory.ts stats     --repo <path> [--goal <name>] [--json]
bun bin/factory.ts clean     --repo <path> --goal <name> [--run-config <path>]
bun bin/factory.ts records   --repo <path> --goal <name> [--run-config <file>]
                             [--step <id>] [--role <role>]
                             [--cause <kind>] [--iteration <n>] [--json]
bun bin/factory.ts steer     --repo <path> --goal <name> <file | ->
bun bin/factory.ts validate [--step <id>] [--run-config <file>] [<file>...]
bun bin/factory.ts schemas  --out <dir>
bun bin/factory.ts prompts  --dry-run --repo <path> [--out <dir>]
bun bin/factory.ts lease    run --semaphore <name[=max]>... [--scope <scope>] -- <cmd> [args...]
bun bin/factory.ts lease    acquire --semaphore <name[=max]>... [--scope <scope>] [--json]
bun bin/factory.ts lease    release <lease-id>
```

| Command | Does |
| --- | --- |
| `init` | Writes `.factory/repo.yaml` when missing, creates the goal layout, copies `--intent` to `<goal>/intent.md` or writes a template. Never overwrites an existing intent. |
| `run` | Loads the three config layers, pre-flights, takes the goal lock, recovers interrupted records and stale worktrees, then alternates boundary consults with task dispatch for the iteration budget. |
| `canary` | Probes one harness/model combination through the same harness factory as `run` with the trivial, task (stages a task file and context map outside the worktree and checks the reply carries both tokens) and `--bigger` architect legs, in an isolated temp directory. Exit 0 pass, 1 fail. |
| `status` | Derives goal state from task files and records, prints one line per task, every parked cause and the last summary path. `--run-config` names the run layer whose records root status reads. Launches nothing. |
| `status --json` | Derives and prints fresh status in `status.json`'s shape from current tasks and records. Launches nothing. |
| `status --yaml` | Prints the stored snapshot as YAML, deriving it when none exists; `status.schema.json` from `factory schemas` is its published schema. |
| `stats` | Derives turns, tokens, harness and list cost, unpriced turns and wasted turns per goal. Without `--goal` it reports every goal under the artifact root; `--json` prints the rows as JSON. |
| `clean` | Removes the goal's disposable worktrees (terminal tasks, the merge scratch, and a landed goal's checkouts), temp files the atomic writers left under its artifact folder, and session runs past `run.sessions.keepRuns`. Unmerged or dirty worktrees stay; a running goal refuses. |
| `steer` | Writes a steer file into the mailbox inbox atomically. |
| `validate` | Checks each named schema-enforced file with the gate's validators: `tasks/*.md`, `class.yaml`, `outcome.yaml`, `outcome/*.yaml`, `mailbox/holds/*.yaml`, `repo.yaml`, `run.yaml`, `process.yaml`, `infra.yaml`. `--run-config` names the run config explicitly, including one not named `run.yaml`. A repo, process or run file also gets the non-model pre-flight checks (required aliases and chains, unregistered alias, fallback harnesses, quota pools, task types and trivial-flow follow-ups, portability edges, configured executables, writable roots outside the repo) — launches nothing; findings that do not stop a needed role or read a needed file print as warnings. Exit 0 all valid, 1 any invalid or unknown kind. |
| `records` | Queries the append-only step records by `--step`, `--role`, `--cause` kind and `--iteration`; prints YAML or a JSON array with `--json`. `--run-config` names the run layer whose records root records reads. Includes an unfinished record whose turn started but did not end. |
| `schemas` | Writes every kernel schema as JSON Schema (`task`, `outcome`, `qa`, `hold`, `class`, `infra`, `repo`, `run`, `process`, `gate`, `status`, `record`) for editors and the artifact LSP. |
| `prompts --dry-run` | Renders every turn prompt exactly as a run would send it: the role instruction with prepared file path references, the launch-folder block and its prepared file bodies, the raw messages, any partials and the rendered subagent definition, plus the launch-folder template itself. Prints to stdout, or writes one file per render under `--out`, so prompt shadows and config edits can be inspected before a run. |
| `lease` | Takes machine-wide or repo-scoped SQLite leases for commands (`lease run`) or multi-command scripts (`lease acquire` / `lease release`, owned by the calling script process). See [leases.md](leases.md) for options, exit codes and shell/PowerShell/Python examples. |

Prompt variables are registered once, with level and sample, in `src/kernel/prompt-var-registry.ts` and the lint gate fails on unregistered references or unused entries. Prompts live in the mirrored `top/` + `include/` tree and overlay per mirrored file (see config.md prompt overrides).

A launch from a pin also reads that pin's `gate.yaml`: an absent or invalid
record refuses the run before any goal write, and a red one warns in `status`.
Prompt-contract findings warn in `status` too; only a configured step's prompt
that is certain not to render refuses the launch.

`init` creates the goal directory under the configured artifact root
(`.factory/artifacts` by default; the repo config's `artifacts.backend` may move
it into the repository or a separate one). The goal name must be kebab-case.

## Goal layout

```
<artifact root>/<goal>/
  intent.md plan.md tasks/    # intent, plan and one file per task
  epics/<epic>.md             # one plan per architect scope
  class.yaml                  # the front's classification
  infra.yaml                  # the infra turn's gates, tiers and observed status
  mailbox/{inbox,processed,outbox,holds}/
  concern-history/{concerns.md,remarkables.md}  # every concern decision and remarkable, kernel-written
  iterations/<n>/{context-pack.md,summary.md,metrics.yaml,plan-bullets.json}
  metrics.yaml
  status.json                 # machine-readable snapshot
  dashboard-open.html         # redirect page to the goal's served dashboard
```

`plan.md` has two parts: the design — implementation flow, edge cases,
architectural decomposition, scope and blast radius — and the milestones, each
with a numbered `outline:` of the work, which the PM turns into tasks. A task
bullet replaces an outline piece whose cut matters. A task's `design`
frontmatter holds design selectors: plan headings, optionally with
`#Lstart-Lend` over the heading's section. The kernel copies the selected text
into the task body verbatim under `## Design (from the plan)`, and the text of
the concerns the task cites, when the task is created, and again when these
references or its `revision` change. A later plan edit does not alter an
existing task. A selector that resolves to nothing is a finding.

## Iteration lifecycle

1. Pre-flight resolves aliases, fallbacks, models, efforts, auth, binaries, the
   base branch, the roots and the base gates. Nothing is written before it
   passes.
2. The goal lock admits one launch per goal. An interrupted iteration resumes
   in place; a pass that died
   inside ingestion adopts the outcome its turn delivered once the step's
   artifact is on disk and continues that same iteration, so stale worktrees
   are recovered and a half-delivered step reruns instead of counting.
3. The boundary runs the kernel turns the iteration needs: front (classify a
   fresh goal), the configured ingestion steps (the shipped `infra` step writes
   `infra.yaml`; its gates drive the task runs when the repo config declares
   none), tech lead, architect consult, plan review, digest, pack preparer,
   PM/steward. The architect owns `plan.md`.
4. Dispatch runs each ready task's flow in its own worktree — one per repo for
   a manifest project — step by step, with real gates that run once over the
   combined parent, and a squash merge into the goal's integration branch. The
   prompts name every repo's worktree, and pre-flight and the base gates cover every repo. State comes from
   the task files plus the append-only records, so a crash never needs a state
   repair.
5. The iteration writes one `iterations/<n>/summary.md` and `metrics.yaml`, then
   `status.json`. See [metrics.md](metrics.md) for what
   those report.

A `done` decision closes the goal only when no open task or debt remains;
otherwise the state stays active and the next launch continues. A `blocked`
decision parks the goal until a steer arrives.

## Resume

A relaunch into an interrupted iteration resumes it in place: no separate
attempt record or refusal; spent iteration budgets and a goal hold drain the
resumed dispatch to the boundary like any iteration; a plan check that
summoned the architect runs the boundary before dispatch; pending-steer holds
keep their task stopped until the PM answers.

Under the goal lock every unended record is dead — recovery seals it `infra: crash`
(adopting a completed ingestion outcome), recovery commits the
interrupted turn's tree, and normal dispatch relaunches the step; a crash seal
counts in derive like a reported crash, so the flow's crash-repeat accounting
(two repeated stops on one step raise the `infra` signal) bounds a step that
dies on every attempt. An exception out of launch recovery goes to the infra
agent once with evidence; a prescribed retry reruns recovery once, anything else
stops the launch resumably instead of crashing it.

An iteration that died before its decision — inside the ingestion sequence —
also resumes in place: a step whose turn already wrote a valid outcome and its
promised artifact (the front's class, the scout's code map) is adopted with it,
so the completed steps are not rerun, a done outcome the step never backed is
sealed a crash and reruns, the adopted turn is priced as unpriced (its usage
died with the process), and the boundary runs in that same iteration. A clean
resume is script-only: dispatch starts from the records with no digest and no
PM turn first. A problematic resume — a task file the scan quarantined or an
unreadable hold file — gets the digest and a PM repair turn before dispatch. An
artifact the turn leaves broken (a task file that does not read again while an
open task names it, or until a `task` route files a replacement with
`replaces: [<slug>]`; holds that do not read cleanly) earns further PM turns,
each listing what is still broken, up to `limits.resumeRepairTurns`; at that
bound the launch stops `launch-bound` with each artifact and its cause, and
dispatches nothing. An architect route (a stall waits for the architect too)
ends the repair turns; it, or an underivable graph finding from a repair turn,
runs the boundary before dispatch in the same iteration, and that ruling
counts as the pass's progress. A resumed pass that starts no task turn and
runs no boundary does not consume the `iterations` budget: the boundary runs
next in the same launch.

## Boundary, parks and concern judgment

An iteration is one architect consult plus the task dispatch it starts. When
open work remains, the boundary runs the tech lead first: a `progress`
verdict resumes dispatch without a consult, bounded by
`limits.planCheckRounds`; the consult runs on `architect`, when nothing is open,
or when the bound is hit.

While tasks run, the tech lead reviews the execution against the plan: when
enough has happened since his last look (`executionReview` in the process
config), when something that waits for him blocks other work, or when nothing
else can start. Until he has decided, running tasks go on, CI/CD repairs start
and no other task does. He may reorder, cut, retype, add, hold or cancel tasks
that have not started, decides the concerns passed to him, and says whether the
architect is needed: for a brief consult on a few questions, or for a full one.
That call waits until nothing else can start and then opens the next iteration;
`status` names a pending call. A second call since the last full consult, and
every call in a saga, runs the full flow. A review spends no plan-check round.

An unstarted task can wait in two ways, both set in its frontmatter and shown
by `status`. `onHold: <question>` waits for the architect, and what depends on
it waits too. `deferred: <reason>` is work the goal stands without, by decision
of the architect: it holds nothing else, the goal may close without it, and the
file stays for a later goal.

When the dispatch set runs out with fresh parks, the PM decides each one in the
same iteration — amend on its kept branch with the park's evidence, replace,
split, cancel, or leave for the architect — whether or not the wave merged
anything. An amended task reruns on its kept branch, after merging a moved head
in its first turn, and on its step's next alternate.

The concern turn records every judgement it takes: a concern that makes the
remaining work wasteful leaves a hold naming the tasks it withholds, one it
forwards keeps an empty hold and goes to the tech lead, and a stale one closes
with a reason. The mark is a `mailbox/holds/<concern-id>.yaml` file,
so a judged concern is never asked twice and a concern's hold lapses when no
record raises it any more. Debt leaves the same way: cite it in a task to own
it, close it with `debtClosed`, or leave an empty hold for the tech lead.

After the first iteration a pack-preparer turn reads the script's derived
status data and returns the sections to carry, each rendered as its heading,
one summary line and a pointer into the data. When the preparer fails, outage
included, it tries its alias fallback chain; then the script renders every
section collapsed and records the fallback as a glitch. Iteration-1 and epic
packs collapse the same way. A flow that names a `preparesPack` step replaces
the boundary preparer — that step runs in the flow, writes the assessor's
evidence, and its `packSections` re-renders the pack before the architect; no
`packprep` turn runs.

## Flow execution

A step may name `repairPrompt` (the template its in-session repair ask renders),
`deliverable` (the product the ask and the missing-outcome finding name;
default `outcome`, or `verdict` on an acceptance step) and `outcomePath` (the
record-relative file its outcome lands in; default `outcome/<step-id>.yaml`).
It may also name
`unfinishedPrompt`, the ask sent when the turn settles no outcome at all (it
explored or planned instead of finishing); the shipped implement step of every
flow names `unfinished-turn`, and a step that names none keeps the outcome-only
repair. A `qa: true` step carries its own outcome schema (`qa: {verdict: accept
| changes, findings}`) and acceptance duty; QA and the reviewer share the
acceptance round, so a QA change request costs the same round budget as a
review's. QA's own test and script edits are gated again before the reviewer
reads the tree.

The `resolve` step is outside the normal agent sequence: it renders the
task-local `resolve` prompt, and a squash merge that conflicts runs one turn
with that prompt that settles one merge per affected repo — merging each
listed head into that repo's task branch and resolving its conflicts — then
validation after it is fast-gate only (no slow suites) and the merge retries.
The wave-end steward keeps its own prompt. A second conflict parks, the
wave-end steward remains the fallback, and a resolution that changed files
outside the conflict set goes through QA and review before it lands. The
wave-end steward runs when a merge conflicts or when the goal branch is red: a
parked branch whose last merged result ran red is a red-after-merge candidate —
its turn receives the red gate log and repairs the merged result on that branch,
then the merge queue re-runs its gates. A branch the kept-land pass can still
land (its approve covers the tip, or its review-less flow's checks are green)
stays with kept-land until its wave-end attempt; kept-land runs there first and
at the boundary last, and a branch that attempt cannot land — a conflict or a
red — is the steward's on the same pass. A step that names no `repairPrompt`
renders the process-level `repairPrompt` (default `delivery-repair`). The
architect names `architect-repair` because its ask also requires the plan edit
on disk; the default template then carries no role branch.

A flow step may name `alternates: [<alias>…]` to change the model on retry: the
step's alias runs first, and after each failure-kind launch — no outcome after
the reminders, an agent-declared `failed`/`blocked`, or fix rounds exhausted on
red gates — the next attempt at that step runs on the next alternate, staying on
the last one once the list is spent. The position is derived from the step
records, so an amend or a relaunch lands on the same alternate; a turn that
delivered after its reminder did not fail. An alternate resolves its own
fallbacks and quota pool, and a task `tier` still escalates the producer.

A step may name `followUp` to decide how its later turn follows the one it
repairs — the productive step's fix turn, or a review round after the first.
`same-session` (the default) continues the step's own compacted session on its
alias; `de-novo` starts fresh; `different-model` runs the later turn on `alias`
without a session, or with `keepSession: true` continues the step's compacted
session across the switch when the portability graph admits it (the same
harness always, another harness only along a declared edge). The prompt stays
the step's: the retry changes the model, not the role. Pre-flight refuses
`followUp` on a step of the trivial flow (`just-implement`): a trivial task
implements in the front's session, so the step never follows up.

The kernel adds one technical finding of its own: an in-place edit to the bullet
of a task whose file already exists and did not follow. The fix is an in-place
amend: the PM rewrites the task file and bumps `revision`, which re-derives a
parked task to pending on its kept branch; a deps-only change bumps nothing.
The one other leave is an explicit `cancelled: <slug> — reason` line in the
plan, and a removed bullet is restored or cancelled the same way. The derive
turn stores each plan's bullets, with closed bullet blocks dropped, and each
open task's revision in `iterations/<n>/plan-bullets.json`, and an accepted
stall- or plan-check-route amend refreshes the stored revision; the comparison
catches a bullet or any of its nested lines. A merged, finished or cancelled
bullet carried in full is a finding; new, amended and unchanged bullets are
not.

### Hierarchy

`hierarchy.depth: 2` makes the architect register in `plan.md` live: one bullet
per epic (`- epic \`auth\` | architect \`subarchitect\` | plan \`epics/auth.md\` |
scope \`src/auth/**\` | opened i7 | active`, optionally ending
` | after \`<epic>,…\``: the epics it builds on, which run first; absent means
bottom). The boundary checks the active
epics bottom-to-top (foundations first) and then the goal, runs the bottom-up subarchitect report
pass, then the main architect's top turn. After that outcome names
`epicConsults`, each selected active epic gets its own direction turn — first
consult included, each on the architect alias with its own epic plan and its
own resumable, compacted session — then a plan review runs for every changed
plan, then the PM. A first iteration runs only the top-down pass; a done
iteration only the bottom-up pass. Every subarchitect consult is a separate
turn, on every harness. Active epics omitted from `epicConsults` are not
launched. A subarchitect whose last decision was `done` and whose epic has no open
task is left out until a task reopens it. Each subarchitect's outcome paragraph
is written to `iterations/<n>/epics/<epic>/summary.md`. Depth 1 never parses the
register and keeps today's single-architect flow.

## Records

The records root defaults to `<worktreeRoot>/.records` (outside the goal's
artifact tree) and is never committed by a git backend:

```
<records root>/<goal>/
  goal.yaml                # names the goal directory this record tree belongs to
  <NNNNN>-i<iteration>[-<slug>]-<step>-r<round>/
  logs/run-<launch>.log    # the launch console tee
  plan-sessions/<n>.json   # PM resume handles, out of the artifact tree
```

Each `<NNNNN>-i<iteration>[-<slug>]-<step>-r<round>/` directory holds
`started.yaml` (written before the turn), `end.yaml` (commits it and seals its
files read-only) and `outcome/<step>.yaml` (the accepted agent outcome; older
records hold a single `outcome.yaml`, still read). Records are
append-only and never rewritten. Read a failed turn's directory before
relaunching; `end.yaml` names its stop and usage. `factory records` filters the
merged view by step, role, cause kind and iteration; `factory schemas` publishes
that shape as `record.schema.json`. Agents are not pointed at records under this root: a step named in process `recordsGrant` may be pointed at them, while every other step's launch folder and prompt withhold the root and deliver its outcome from the folder.

## Steering

`factory steer --repo <path> --goal demo notes.md` (or `-` for stdin) puts the
file in `mailbox/inbox/` without a partial-file window. Dispatch watches the
inbox on its own five-second timer, independent of the turns it runs, so a
steer that arrives during a long turn gets its one PM steer turn before that
turn ends: a steer is announced once its content has held for
`limits.steerDebounceSeconds` (default 60); the configured debounce gates every
dispatch pass, so a pass with a steer inside its window waits the remainder out.
When a PM turn is running, the steer is first sent into it through `acpx steer`
and the PM takes it into its own routes; an agent that cannot be steered, an
urgent steer and a boundary steer go to their own PM turn instead.
Everything announced together gets one turn, and a steer that arrives before the
goal has a plan waits for the plan, because the PM routes nothing without one. A steer that arrives while
nothing is in flight takes the same PM turn at the next boundary, before the
architect: the PM answers it, writes its task or spike, routes it to the intent
agent, or hands it to the architect. An `intent` route is carried into
`intent.md` first, and the architect's pack shows the diff and the steer record.
A steer the PM cannot route reaches the architect, who marks it processed and
writes its answer to `mailbox/outbox/steer-<id>.md`.

A steer whose file starts with `urgent: true` frontmatter is the exception: it
is not answered by the PM. Dispatch stops starting new work, in-flight tasks
finish, and the next iteration's architect consult reads the steer with the flag
shown as `[urgent]`. The frontmatter block is not part of the steer text.

A steer with `at: boundary` frontmatter (or prose asking to wait for the boundary) is held unprocessed until the next architect consult without draining dispatch or triggering a PM turn.

A steer whose frontmatter names `epic: <name>` belongs to that epic: only its
epic's PM routes it, only its epic's architect reads it, and the top PM and
architect never see it. The epic must be active in the architect register; a
name outside it leaves the steer goal-level.

```markdown
---
epic: auth
---
Keep the auth interface steady.
```

```markdown
---
urgent: true
---
Stop the rollout and consult me.
```

A hold file in `mailbox/holds/` parks the named task until it is resolved or
removed. A concern's or debt's empty hold records its judgement and parks nothing.

## Status and dashboard

- `status.json` sits beside the goal's task files; the kernel rewrites it after
  each agent launch and finish, and `status --json` derives fresh state in the
  same shape.
- `factory dashboard <goal>` (also started beside an enabled `factory run`)
  serves the read-only dashboard from disk behind the `dashboard-open.html`
  redirect page token. Views cover landing statistics, tasks as hierarchy and
  dependency graph, task details with every agent's outcome, goal-level
  agents, live and kept transcripts tailed backwards in growing chunks, metrics
  and iteration summaries, delivery status, open concerns and steers. Every
  list accepts `field:value` exact filters, substring text and `/regex/flags`
  expressions matched against individual field values (anchored expressions
  match one field's whole value). The Ant Design UI is bundled into the
  package and served locally; no request leaves the host.
- `status` text is the quick read; `--json` is for editors, scripts and the
  dashboard's data source. Both derive from the same records.

## Exit codes and signals

`run` exits `0` goal done, `1` failure, `2` blocked, `3` launch bound, stop file, or
promote stop, `130`/`143` interrupted by SIGINT/SIGTERM. The first signal
drains: no new dispatch, in-flight turns finish. The second aborts in-flight turns: a task turn commits its partial tree
and ends `cancelled`, so the relaunch dispatches the step again from the
committed tree (other turns still settle `cancelled` and record their
partial usage). Creating the stop file
(default `<goal>/STOP`) stops new agentic launches gracefully while in-flight
turns finish. A bounded launch or stop-file pause ending in `3` is normal;
relaunch the same command to continue. A promote stop names the goal build to
promote: promote it, then relaunch the same command to continue.

See [config.md](config.md) for the layers, [metrics.md](metrics.md) for the
iteration summary and [SKILL.md](SKILL.md) for the walkthrough.
