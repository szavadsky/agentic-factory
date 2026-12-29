# Software Factory

A deterministic kernel that runs one goal as bounded iterations over coding
harnesses. Each iteration is one architect consult plus the task dispatch it
starts; tasks run in git worktrees behind real gates, QA and review, and merge
into the goal branch. State is derived from task files and append-only
records, so a stopped launch resumes without repeating work.

## Start

The operator skill is [skills/run-factory/SKILL.md](skills/run-factory/SKILL.md):
intent placement, config, launch, dashboard and steers. Its walkthrough runs
green on the fake harness in the test suite.

Install the CLI in one line with Bun:
`bun add -g github:szavadsky/agentic-factory` (or
`bunx -p github:szavadsky/agentic-factory factory` without installing;
pin `#v<version>`); install the omp plugin with
`omp plugin install github:szavadsky/agentic-factory`. From a source
checkout:

```bash
bun install --cwd plugins/software-factory --frozen-lockfile
cd plugins/software-factory
bun bin/factory.ts init   --repo "$REPO" --goal demo --intent "$REPO/INTENT.md"
bun bin/factory.ts run    --repo "$REPO" --goal demo --run-config "$REPO/.factory/run.yaml" --iterations 1
bun bin/factory.ts status --repo "$REPO" --goal demo
```

Released tarball: `gh release download v<version> -R szavadsky/agentic-factory`,
extract the tarball and run `bun <plugin-dir>/bin/factory.js` (Bun only);
`factory unpack` writes editable default config and prompts to `.factory/`.

## Reference

- [kernel.md](skills/run-factory/kernel.md) — commands, goal layout, iteration lifecycle, records, steering and exit codes.
- [config.md](skills/run-factory/config.md) — the repo, process and run layers, harness profiles, pre-flight and validation.
- [sandbox.md](skills/run-factory/sandbox.md) — the run-config sandbox wrapper and the paths it must bind.
- [leases.md](skills/run-factory/leases.md) — `factory lease` command and script forms with shell, PowerShell and Python examples.
- [metrics.md](skills/run-factory/metrics.md) — the iteration summary and the metrics it reports.
- [optimization.md](skills/run-factory/optimization.md) — loop-based optimization goals on the shipped task types.
- [docs/prompt-templates.md](docs/prompt-templates.md) — prompt rendering, fragments and `prompts --dry-run`.

`prompts --dry-run` renders every prompt the loaded config names, follow-up
asks included (resume, reminder, repair and last-call), to stdout or
one `<name>.md` per render under `--out`, so shadows and config edits are
visible before a run. Prompt files are overlaid per file, the run-layer
`promptsDir` > `.factory/prompts/` > the process-layer `promptsDir` > shipped.

## Gates

Fast gates run directly in the dirty worktree using the installed package
dependencies; from `plugins/software-factory`:

```bash
bun run typecheck
bun run format
bun run lint
bun run schema-validation
bun scripts/run-tests-cached.ts --suite fast
```

The slow `package-gates` gate exports the package to a temp dir, installs
from the lockfile, and runs typecheck, the fast suite, format, lint
(including the doc-link check), and schema-validation via
`plugins/software-factory/scripts/gates.sh plugins/software-factory fast`.
Note `gates.sh all` runs full promotion parity (all declared package scripts,
including the full no-model suite).

Both `bun run test:gate` and `bun run test` run the full suite through the tests gate runner (admission lease included).
Each test file runs under its suite's `hangBoundSec`
(`config/test-suites.json`); a case states a timeout of its own only when
timing is what it asserts. The whole run's limit is computed per run from
recorded test durations, workers and measured host speed and handed down as
a run budget counted in active run time (queue waits excluded), with a generous
default for tests without a recorded duration.
Timed-out cases are rerun by file and case name up to
`FACTORY_TIMEOUT_ATTEMPTS` timeouts in a row (default 3, counting the first);
assertions and crashes fail at once and retry results merge by case.
The plugin manifest is
`.claude-plugin/plugin.json`.

## Layout

`bin/factory.ts` is the CLI entry; `src/kernel` owns state, gates, worktrees,
dispatch and merges; `src/harness` holds the adapters; `prompts/` holds the
LiquidJS role templates; `config/` holds the process and harness defaults;
`schemas/` holds the JSON Schemas; `test/` is the suite.
