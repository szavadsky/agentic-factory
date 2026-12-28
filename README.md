# Agentic software factory

An orchestration layer above coding harnesses. One intent becomes a plan, and
the plan becomes bounded iterations of tasks on cheap models: each task in its
own git worktree, behind real gates, QA and review, merged into the goal
branch. State is on disk, so a stopped launch resumes without repeating work.

The product is [plugins/software-factory](plugins/software-factory/README.md)
(TypeScript, Bun); its operator entry point is the
[run-factory skill](plugins/software-factory/skills/run-factory/SKILL.md).

## Install

Requires Bun (with `bun x`) and git. Install the factory CLI from the GitHub
repository in one line:

```bash
bun add -g github:szavadsky/agentic-factory    # links `factory` into ~/.bun/bin
```

Run without installing via
`bunx -p github:szavadsky/agentic-factory factory --help`; pin a release with
`#v<version>`. The same repo installs as an omp plugin with
`omp plugin install github:szavadsky/agentic-factory` (skills `run-factory` and
`prepare-goal`).

For a source checkout:

```bash
bun install --frozen-lockfile --silent
bun install --cwd plugins/software-factory --frozen-lockfile --silent
```

The root install supplies local `tsc`, Biome and YAML/JSON LSP servers referenced by the configs; omp's TypeScript and Biome servers use those installed binaries, while YAML/JSON and Claude/Zed use `bun x` package specs (no `bunx` shim dependency). The artifact YAML launcher prefers a provisioned server or pinned local package and otherwise runs `bun x` in the inherited environment.

Releases ship the plugin as a self-contained tarball (Bun only): download
`software-factory-<version>.tar.gz` from
[GitHub releases](https://github.com/szavadsky/agentic-factory/releases),
extract it and run `bun <plugin-dir>/bin/factory.js`; see
[CONTRIBUTING.md](CONTRIBUTING.md#release).

- [docs/pitch.md](docs/pitch.md) — the problem, the actors, harness configuration, goal sizes, fast and slow gates, failure handling and related work.
- [INTENT.md](INTENT.md) — the binding intent and the principles behind the design.
- [CONTRIBUTING.md](CONTRIBUTING.md) — setup, gates and conventions.
- [LICENSE](LICENSE) — MIT.
