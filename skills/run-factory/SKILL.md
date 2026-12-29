---
name: run-factory
description: Operate the software factory on a target repository — place the intent, configure the repo/process/run layers, launch bounded iterations, watch status, cost and the HTML dashboard, and steer a live goal. Use when asked to run the factory, start or resume a goal, inspect a parked goal, or configure a factory run.
---

# Run the factory

CLI: `factory` after `bun add -g github:szavadsky/agentic-factory` (or
`bunx -p github:szavadsky/agentic-factory factory`); in a source checkout
run `bun bin/factory.ts` from the plugin directory. Goal commands need
`--repo <target>` and `--goal <kebab-name>`. State derives from the goal's
task files and append-only records in the configured artifact store
(default: plain folder); no daemon or state file to repair.

## 1. Intent placement

- One Markdown file holds the WHAT, acceptance criteria and constraints.
- `init --intent <file>` copies it to `<goal>/intent.md`, writes
  `.factory/repo.yaml` when missing and creates the goal layout; without
  `--intent` it writes a template. An existing intent is never overwritten.
- `intent.md` changes only by owner decision, between launches. Never pre-edit
  `plan.md` (architect-owned): plan problems go through `steer`.
- `run` refuses a goal whose `intent.md` is missing.

## 2. Config

Repo/process/run layers merge and validate with one report naming file and key:
[config.md](config.md).

- **Repo** — `.factory/repo.yaml`, tracked: base branch, artifact root, setup
  commands, gates and their formats.
- **Process** — package `config/process.yaml` plus `.factory/process.yaml`:
  flows, task types, boundary roles, plan review.
- **Run** — transient: aliases, harnesses, limits, roots, prices; defaults to
  `.factory/run.yaml`, else `--run-config`/`FACTORY_RUN_CONFIG`.
- Worktree, session and record roots are run-layer and outside the repo;
  pre-flight refuses a `worktreeRoot` inside it and warns on
  `sessions.dir`/`records.dir` findings.
- Run-config `sandbox` wraps every child a launch starts (`git`, setup, gates, harness processes and pre-flight probes) with one operator-supplied wrapper passed verbatim before `--`; the kernel builds no per-turn profile. Pre-flight checks its binary: [sandbox.md](sandbox.md).

## 3. Launch

Run from the plugin directory, `REPO` set to the target checkout; the
fence is the operator walkthrough, test-green on the fake harness.

Before the first `run`, declare gates in `.factory/repo.yaml` or set
`requireGates: false` when the repo intentionally runs none: `init` writes an
empty gate list, so a gate-less launch stops as infrastructure.

```bash run-factory-walkthrough
bun bin/factory.ts init --repo "$REPO" --goal demo --intent "$REPO/INTENT.md"
bun bin/factory.ts steer --repo "$REPO" --goal demo "$REPO/notes.md"
bun bin/factory.ts run --repo "$REPO" --goal demo --run-config "$REPO/.factory/run.yaml" --iterations 1
bun bin/factory.ts status --repo "$REPO" --goal demo
bun bin/factory.ts status --repo "$REPO" --goal demo --json
```

- `run` pre-flights models, effort, fallbacks, binaries, roots and base gates,
  takes the goal lock, recovers interrupted records and stale worktrees, then
  alternates boundary consults with task dispatch.
- Bounds: `--iterations N`, `--plan-check-rounds N`, `--wall-minutes M`,
  `--usd N`, `--subscription-use N`, plus the run config's limits. Exit `0`
  done, `1` failure, `2` blocked, `3` launch bound, stop file or a promote stop,
  `130`/`143` signal. Exit `3` is normal: relaunch the same command (a promote
  stop needs the named build promoted first).
- `canary <harness/model> [--bigger]` probes one combination through `run`'s
  harness factory before configuring it; the task leg reads a staged task file
  and context map outside the worktree. Exit `0` pass, `1` fail.
- Long launches: redirect output to a file.

### Operating a launch

A started process is not a working factory. After every launch and relaunch,
watch it until the first turn dispatches.

- Launch from a clean environment when the operator is itself a coding agent:
  unset `BUN_OPTIONS`, `NODE_OPTIONS`, `OMPCODE`, `OMP_BASH_SESSION` and
  `PI_*` (`env -u <name> … bun bin/factory.ts run …`). Inherited, they can
  hang a harness's model probe, and pre-flight spends an hour before refusing
  with `cannot probe model`.
- Read the run log, `<recordsRoot>/<goal>/logs/run-<launch>.log`, without its
  `heartbeat` lines: a heartbeat proves the process lives, not that it
  progresses. Pre-flight logs each step's duration and, every 30 s, the step
  still running; a record walk past 30 s logs its position.
- Check 2 minutes after the launch, then every 5 minutes until the first turn.
  A pre-flight step past 5 minutes, or a position that does not move, is a
  fault to diagnose, not to wait out:
  1. Which step, and at what rate (position over time).
  2. The kernel process: CPU and IO over 15 s, and its child processes (an
     `acpx`, agent or `git` child that never exits).
  3. The host: CPU saturation and file latency from other factories or test
     suites, including inside WSL (`wsl -e ps -eo pid,pcpu,etime,args
     --sort=-pcpu`, `wsl -e cat /proc/loadavg`), and on-access antivirus.
- Never stop a process you did not start; report it to its owner.
- A report names the step, its position and rate, the cause and the action
  taken. "Pre-flight is slow" is not a report.
- A cause inside the factory is fixed, not tolerated: fix it, then relaunch.
  Advice for the running goal goes in a steer (§5) instead.

## Release install

- Install in one line with Bun: `bun add -g github:szavadsky/agentic-factory`
  (pin `#v<version>`), or `omp plugin install github:szavadsky/agentic-factory`
  for the omp plugin; run the installed `factory` command.
- Released tarball: download `software-factory-<version>.tar.gz` from GitHub
  release `v<version>` (`gh release download v<version> -R szavadsky/agentic-factory`),
  extract it, and run `bun <plugin-dir>/bin/factory.js` (Bun only); in a source
  checkout run `bun bin/factory.ts` from the plugin directory. The
  commands are identical for both entries.
- Run it: `init --repo <repo> --goal <name> --intent <file>`,
  `run --repo <repo> --goal <name> --run-config <file>`,
  `status --repo <repo> --goal <name>`; the Launch walkthrough and
  [kernel.md](kernel.md) cover exits.
- Unpack editable defaults: `unpack [--repo <path>] [--force]
  [--prompts-only|--config-only]` writes the shipped process config to
  `<repo>/.factory/process.yaml` and the shipped prompts tree to
  `<repo>/.factory/prompts/` (mirrored paths), skipping existing files unless
  `--force`. Unpacked files shadow shipped ones, so re-diff after upgrading;
  delete a file to fall back to the shipped default.
- Expand prompts: `prompts --dry-run [--repo <path>] [--out <dir>]` renders
  every prompt the loaded config names to stdout, or one `<name>.md` per
  render under `--out`: turn prompts as the role instruction plus their
  launch-folder block and prepared file bodies, raw message templates,
  partials and the subagent definition as rendered, and the launch-folder
  template itself. Overlays mirror the tree under
  `.factory/prompts/` (`top/initial/`, `top/messages/`, `include/`). See
  [config.md](config.md#prompt-overrides-and-the-dry-run).
- Validate configs and overlays: `validate <.factory/repo.yaml|run.yaml|process.yaml>...`
  checks each named file with the gate's validators and, for these config
  files, the repo, process and run layers together; `validate --run-config
  <file>` validates a run file by path, also selecting the run layer when a
  repo or process file is the positional file. `prompts --dry-run` loads the
  three config layers and surfaces overlay load errors before rendering.

## 4. Status

- `status` — derived goal state: one line per task, every parked cause, last
  summary path; launches nothing.
- `status --json` — fresh snapshot in `status.json`'s shape, without launching.
- `status --yaml` — stored snapshot as YAML, derived when none exists;
  `factory schemas --out <dir>` publishes its schema.
- `stats` — turns, tokens, harness and list cost, unpriced and wasted turns per
  goal; without `--goal`, every goal under the artifact root; `--json` gives the
  rows as JSON.
- `clean` — removes disposable worktrees (terminal tasks, merge scratch),
  atomic-write leftovers under the artifact folder, and session runs past
  `run.sessions.keepRuns`; refuses while the goal runs, keeps unmerged or dirty
  worktrees.
- Dashboard — `factory dashboard <goal>` serves the read-only dashboard from
  the goal on disk (also started beside an enabled `factory run`). Open the
  goal folder's `dashboard-open.html` redirect page to sign in. Views cover
  landing statistics, tasks as hierarchy and dependency graph, task details
  with every agent's outcome, goal-level agents, live and kept transcripts
  tailed backwards in growing chunks, metrics and iterations, delivery status,
  open concerns and steers; every list accepts field:text exact filters,
  substring text and /regex/flags expressions matched per field. Assets are
  vendored in the package's `vendor/` directory and served locally; no request
  leaves the host.
  `status.json` remains the machine-readable snapshot in `status --json`'s
  shape.
- Iteration record — `<artifact root>/<goal>/iterations/<n>/summary.md` and
  `metrics.yaml`.
- References: [kernel.md](kernel.md) (command surface, goal layout, records,
  steering, exit codes), [metrics.md](metrics.md) (iteration summary, metrics),
  [optimization.md](optimization.md) (loop-based optimization goals on shipped
  task types).

## 5. Steers

- `steer --repo … --goal … <file|->` drops a file into `mailbox/inbox/`
  atomically. Dispatch injects it into a live PM steer turn once its content
  holds past `limits.steerDebounceSeconds` (default 60); else the PM triages it
  at the next boundary, before the architect: answer it, write its task or
  spike, route it to the intent agent, or hand it to the architect, who answers
  only what it is handed (`mailbox/outbox/steer-<id>.md`).
- `epic: <name>` frontmatter makes a steer that epic's: only its PM routes it,
  only its architect reads it; top PM and architect never see it. The epic must
  be active in the architect register, else the steer stays goal-level.
- `urgent: true` skips PM answering: dispatch stops starting new work, in-flight
  tasks finish, the next iteration's architect consult reads it as `[urgent]`.
- `at: boundary` frontmatter, or words asking to wait for the boundary, holds a
  steer unprocessed until the next consult: no drain, no PM turn.
- Failed turn: open its `<recordsRoot>/<goal>/<n>-…/` directory (`started.yaml`,
  `end.yaml`, `outcome/<step>.yaml`; `<recordsRoot>` defaults to
  `<worktreeRoot>/.records`) and `<recordsRoot>/<goal>/logs/run-<launch>.log`
  before relaunching, or query records with `factory records`.
- `factory records [--run-config <file>] [--step <id>] [--role <role>]`
  `[--cause <kind>] [--iteration <n>] [--json]` — YAML by default, `--json` for a
  JSON array.
- `factory validate [--run-config <file>] [<file>...]` checks each named
  schema-enforced file with the gate's validators; `factory schemas --out
  <dir>` writes JSON Schemas for editors and the artifact LSP.

## 6. Prompt templating

Role prompts: LiquidJS templates over `prompts/*.md` fragments in a mirrored
tree: `top/initial/` and `top/messages/` hold top-level templates, `include/`
holds fragments; `{{ name }}` interpolates one value,
`{% include 'rules/clean-code' %}` inlines `prompts/include/rules/clean-code.md`;
strict mode errors on an unknown variable or filter.
Turn variables go in the final `## This turn` block (cacheable stable prefix);
schemas, task types and tiers are library renderer defaults, never passed by turn
code.

- Prompt variables are registered once, with level and sample, in `src/kernel/prompt-var-registry.ts`;
  `bun scripts/lint.ts` fails on an unregistered reference or an unused entry.
- Prompt files overlay per file, most specific first: the run config's
  `promptsDir`, the repo's `.factory/prompts/`, the process config's `promptsDir`,
  the shipped `prompts/`. Config and code name a top template by its bare name
  (`implementer`, `resume`); overlay FILES must sit at the mirrored path under
  that layer's dir: `top/initial/<name>.md`, `top/messages/<name>.md`, or
  `include/<path>.md`. A flat file directly in a layer dir is a load error
  naming the path to move it to. A relative `promptsDir` resolves from the
  repo root. See [config.md](config.md#prompt-overrides-and-the-dry-run).
- `top/messages/launch-folder.md` is the overlayable block appended after a
  turn's role instruction with the launch folder, manifest, outcome and
  validation command.
- `<template>.addendum.md` stacks onto its template at the file's addendum marker
  or, without one, at its end; a full template file at a higher layer replaces
  the stack.
- `factory prompts --dry-run [--repo <path>] [--out <dir>]` renders every prompt
  the loaded config names without launching a turn: turn prompts as the role
  instruction plus their launch-folder block and prepared file bodies, other
  messages, partials and the subagent definition as their effective raw
  render, plus the launch-folder template,
  showing shadows and calibration/`codingRules` edits before a launch.
- `include/rules/calibration` is the default partial; the process config's
  `calibration` replaces it, and the run's `preset` adds its criteria as a
  run-layer addendum, template unchanged. Repo `codingRules` replaces
  `include/rules/clean-code` likewise; a higher-layer file beats either.
- Shared fragments (`rules/scope`, `rules/plan-read-only`, `rules/task-size`,
  `outcome/contract`, `outcome/report`, `rules/clean-code`,
  `rules/no-ceremony`, `review/finding-standards`) are included by every prompt that needs them.
