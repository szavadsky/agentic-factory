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

```bash
bun install --cwd plugins/software-factory --frozen-lockfile
cd plugins/software-factory
bun bin/factory.ts init   --repo "$REPO" --goal demo --intent "$REPO/INTENT.md"
bun bin/factory.ts run    --repo "$REPO" --goal demo --run-config "$REPO/.factory/run.yaml" --iterations 1
bun bin/factory.ts status --repo "$REPO" --goal demo
```

Released plugin: `gh release download v<version> -R szavadsky/agentic-factory`,
extract the tarball and run `bun <plugin-dir>/bin/factory.js` (Bun only);
`factory unpack` writes editable default config and prompts to `.factory/`.

## Reference

- [kernel.md](skills/run-factory/kernel.md) — commands, goal layout, iteration lifecycle, records, steering and exit codes.
- [config.md](skills/run-factory/config.md) — the repo, process and run layers, pre-flight and validation.
- [sandbox.md](skills/run-factory/sandbox.md) — the run-config sandbox wrapper and its writable paths.
- [metrics.md](skills/run-factory/metrics.md) — the iteration summary and the metrics it reports.
- [optimization.md](skills/run-factory/optimization.md) — loop-based optimization goals on the shipped task types.
- [docs/prompt-templates.md](docs/prompt-templates.md) — prompt rendering, fragments and `prompts --dry-run`.

`prompts --dry-run` renders every prompt the loaded config names, follow-up
asks included (resume, reminder, repair and last-call), to stdout or
one `<name>.md` per render under `--out`, so shadows and config edits are
visible before a run. Prompt files are overlaid per file, the run-layer
`promptsDir` > `.factory/prompts/` > the process-layer `promptsDir` > shipped.

## Gates

From the repository root:

```bash
plugins/software-factory/scripts/gates.sh plugins/software-factory all
```

The wrapper exports the package to a temp dir and runs typecheck, the no-model
suite, format, lint (including the doc-link check) and schema-validation.
`bun test` runs the suite directly. The plugin manifest is
`.claude-plugin/plugin.json`.

## Layout

`bin/factory.ts` is the CLI entry; `src/kernel` owns state, gates, worktrees,
dispatch and merges; `src/harness` holds the adapters; `prompts/` holds the
LiquidJS role templates; `config/` holds the process and harness defaults;
`schemas/` holds the JSON Schemas; `test/` is the suite.
