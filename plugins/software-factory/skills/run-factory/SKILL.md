---
name: run-factory
description: Operate the software factory on a target repository — place the intent, configure the repo/process/run layers, launch bounded iterations, watch status, cost and the HTML dashboard, and steer a live goal. Use when asked to run the factory, start or resume a goal, inspect a parked goal, or configure a factory run.
---

# Run the factory

CLI: `bun bin/factory.ts` from `plugins/software-factory`. Goal commands take
`--repo <target>` and `--goal <kebab-name>`. State is derived from the goal's
task files and append-only records in the configured artifact store (a plain
folder by default); there is no daemon and no state file to repair.

## 1. Intent placement

- Write the WHAT, acceptance criteria and constraints in one Markdown file.
- `init --intent <file>` copies it to `<goal>/intent.md` in the artifact store; without
  `--intent` it writes a template. An existing intent is never overwritten.
- Edit `intent.md` between launches; the intent changes only by owner decision.
- Never pre-edit `plan.md`: the architect owns it. Plan problems go through
  `steer`.
- `run` refuses a goal whose `intent.md` is missing.

## 2. Config

Three layers, merged and validated with one report naming file and key:
[config.md](config.md).

- **Repo** — `.factory/repo.yaml`, tracked: base branch, artifact root, setup
  commands, gates and their formats.
- **Process** — package `config/process.yaml` plus `.factory/process.yaml`:
  flows, task types, boundary roles, plan review.
- **Run** — transient: aliases, harnesses, limits, roots, prices. Defaults to
  `.factory/run.yaml`; `--run-config` or `FACTORY_RUN_CONFIG` selects another.
- Worktree and session roots belong to the run layer and must be outside the
  repo; pre-flight refuses a root inside it.
- Harness turns can run inside a per-turn sandbox: [sandbox.md](sandbox.md). A
  run config's `sandbox` block wraps harness spawns (pre-flight probes included)
  with per-turn writable binds while leaving `git` and gates unwrapped;
  pre-flight checks its binary.

## 3. Launch

Run from `plugins/software-factory` and set `REPO` to the target checkout. The
block below is the operator walkthrough; an automated walkthrough test runs the
same lines on the fake harness.

- Before the first `run`, declare the repository's gates in `.factory/repo.yaml`
  or set `requireGates: false` when it intentionally runs none. `init` writes an
  empty gate list, so a launch with no gate stops as infrastructure.

```bash run-factory-walkthrough
bun bin/factory.ts init --repo "$REPO" --goal demo --intent "$REPO/INTENT.md"
bun bin/factory.ts steer --repo "$REPO" --goal demo "$REPO/notes.md"
bun bin/factory.ts run --repo "$REPO" --goal demo --run-config "$REPO/.factory/run.yaml" --iterations 1
bun bin/factory.ts status --repo "$REPO" --goal demo
bun bin/factory.ts status --repo "$REPO" --goal demo --json
```

- `init` writes `.factory/repo.yaml` when missing, creates the goal layout and
  copies the intent.
- `run` pre-flights (models, effort, fallbacks, binaries, roots, base gates),
  takes the goal lock, recovers interrupted records and stale worktrees, then
  alternates boundary consults with task dispatch.
- `--iterations N`, `--plan-check-rounds N`, `--wall-minutes M`, `--usd N` and
  `--subscription-use N` bound the launch (as do the run config's limits); exit
  `0` done, `1` failure, `2` blocked, `3` launch bound, stop file, or a promote
  stop, `130`/`143` signal. Exit `3` is normal for a bounded launch: relaunch
  the same command to continue (a promote stop first needs the named build
  promoted).
- `factory canary <harness/model> [--bigger]` probes one combination through
  the same harness factory as `run` before configuring it; exit `0` pass, `1`
  fail.
- One launch can run minutes to hours; redirect its output to a file.

## 4. Dashboard location

- `status` — derived goal state, one line per task, every parked cause and the
  last summary path. It launches nothing.
- `status --json` — derives and prints the fresh status snapshot in
  `status.json`'s shape without launching anything.
- `status --yaml` — prints the stored snapshot as YAML, deriving one when none
  exists; `factory schemas --out <dir>` publishes its schema.
- `stats` — turns, tokens, harness and list cost, unpriced turns and wasted
  turns per goal; without `--goal` it reports every goal under the artifact
  root, and `--json` gives the rows as JSON.
- `clean` — removes this goal's disposable worktrees (terminal tasks and the
  merge scratch), atomic-write leftovers under its artifact folder, and
  session runs past `run.sessions.keepRuns`. It refuses while the goal runs
  and keeps unmerged or dirty worktrees.
- Dashboard — `<artifact root>/<goal>/dashboard.html`, a static page rendered
  beside `status.json`. Pico CSS and Chart.js are vendored under `vendor/` and
  loaded locally; it leads with the PM's latest summary (or the kernel's
  mechanical account when none was written) and renders one row per intent slug of the
  goal's `delivery-status.md` as one input. Open it in a browser and
  refresh it; it updates only when the kernel writes a snapshot.
- Iteration record — `<artifact root>/<goal>/iterations/<n>/summary.md` and
  `metrics.yaml`.
- [kernel.md](kernel.md) — command surface, goal layout, records, steering, exit codes.
- [metrics.md](metrics.md) — the iteration summary and what its metrics report.
- [optimization.md](optimization.md) — loop-based optimization goals on the shipped task types.

## 5. Steers

- `steer --repo … --goal … <file|->` drops a file into `mailbox/inbox/`
  atomically. Dispatch injects it into a live PM steer turn once its content
  holds past `limits.steerDebounceSeconds` (default 60); otherwise the PM
  triages it at the next boundary, before the architect — answering it,
  writing its task or spike, routing it to the intent agent, or handing it to
  the architect, who answers only what it is handed in
  `mailbox/outbox/steer-<id>.md`.
- A steer whose file starts with `epic: <name>` frontmatter belongs to that
  epic: only its epic's PM routes it and only its epic's architect reads it;
  the top PM and architect never see it. The epic must be active in the
  architect register; any other name leaves the steer goal-level.
- A steer whose file starts with `urgent: true` frontmatter is not answered by
  the PM: dispatch stops starting new work, in-flight tasks finish, and the
  next iteration's architect consult reads it as `[urgent]`.
- A steer with `at: boundary` frontmatter, or words asking to wait for the
  boundary, is held unprocessed until the next consult: no drain and no PM
  turn.
- Failed turn: open its `<recordsRoot>/<goal>/<n>-…/` directory
  (`started.yaml`, `end.yaml`, `outcome/<step>.yaml`, with `<recordsRoot>` defaulting
  to `<worktreeRoot>/.records`) and `<recordsRoot>/<goal>/logs/run-<launch>.log`
  before relaunching, or query records with `factory records`.
- `factory records [--run-config <file>] [--step <id>] [--role <role>]`
  `[--cause <kind>] [--iteration <n>] [--json]` queries those records; YAML by
  default, `--json` for a JSON array.
- `factory validate [--run-config <file>] [<file>]` checks one
  schema-enforced file with the gate's validators; `factory schemas --out <dir>`
  writes JSON Schemas for editors and the artifact LSP.

## 6. Prompt templating

Role prompts are LiquidJS templates rendered from `prompts/*.md` fragments.
`{{ name }}` interpolates one value; `{% include 'partial-name' %}` inlines
`prompts/partial-name.md`. Strict mode: an unknown variable or filter is a
render error. Turn variables live in the final `## This turn` block so the
stable prefix stays cacheable; renderer defaults (schemas, task types, tiers)
are supplied by the library, never passed by turn code.

- `factory variables --out <file>` regenerates `prompts/VARIABLES.md`, the
  per-prompt variable reference.
- Prompt files are overlaid per file, most specific first: the run config's
  `promptsDir`, the repo's `.factory/prompts/`, the process config's
  `promptsDir`, then the shipped `prompts/`. Relative `promptsDir` paths
  resolve from the repo root. See
  [config.md](config.md#prompt-overrides-and-the-dry-run).
- `factory prompts --dry-run [--repo <path>] [--out <dir>]` renders every
  prompt the loaded config names without launching a turn, so a shadow,
  calibration or `codingRules` edit is visible before a launch.
- `calibration` is the default calibration partial; the process config's
  `calibration` replaces it and the run's selected `preset` appends its
  criteria to it, without changing the template. Repo `codingRules`
  replaces `clean-code` the same way; a higher-layer file beats either.
- Shared fragments (`scope`, `plan-read-only`, `task-size`, `outcome`,
  `task-frontmatter`, `clean-code`, `finding-standards`) exist once and are
  included by every prompt that needs them.
