# Contributing

An agentic software factory: an orchestration layer above coding harnesses.
The product lives in `plugins/software-factory` (TypeScript, Bun). Read
`INTENT.md` — the binding intent and its rationale — before changing design,
and `plugins/self-improve/skills/run-self-improve/SKILL.md` for the operator runbook.

## Setup

Requires Bun (with `bun x`) and git. Nothing machine-specific (subscriptions, harnesses,
quota, paths outside the repo) is needed to build or test.

```bash
bun install --frozen-lockfile --silent
bun install --cwd plugins/software-factory --frozen-lockfile --silent
```

The root install supplies the LSP servers referenced by `.claude/`, `.omp/`,
`.zed/` and `.vscode/`. The root and plugin installs supply the local `tsc`
and Biome binaries omp requires; omp's YAML/JSON servers, Claude and Zed use
`bun x` package specs instead of the Windows `bunx` shim; the artifact YAML
launcher prefers a provisioned server or pinned local package and otherwise
runs `bun x` in the inherited environment. Headless Claude Code runs in
untrusted checkouts skip project `.claude/skills` plugins unless `--plugin-dir`
or `CLAUDE_CODE_PLUGIN_DIRS` names the plugin directory.

## Build / self-build

There is no compile step — the factory runs from source with Bun.

A release packs the plugin into a self-contained tarball with entry
`bun <plugin-dir>/bin/factory.js`; `factory unpack` copies the shipped default
config and prompts into `<repo>/.factory/` to edit.

Self-build runs from the live checkout: run the factory from the source in
this worktree, one bounded iteration per launch:

```bash
bun run plugins/software-factory/bin/factory.ts run \
  --repo <path-to-this-repo> --goal self \
  --run-config <path-to-this-repo>/bootstrap/run/self.yaml --iterations 1
```

Pins are recovery only. Promote one commit to a pin for when the live
checkout cannot launch (every declared gate — typecheck, the no-model
suite, format, lint and schema-validation — on a clean export; the result
is written to `<pin>/gate.yaml`, and only an all-pass pin becomes
`current`):

```bash
./bootstrap/promote.sh   # promotes HEAD; promotes a rev if given one
```

To launch from a pin, use
`$HOME/.local/share/factory/pins/current/bin/factory.ts` in place of the
checkout entrypoint.

A launch from a pin reads that pin's `gate.yaml`: it refuses a pin whose
record is missing or unreadable, and a red record warns and the launch
proceeds. `factory status` warns when the latest promotion under the pins
root is red.

## Gates

Fast gates run directly in the dirty worktree using the installed
dependencies from setup; they do not export the package or reinstall. From
`plugins/software-factory`:

```bash
bun run typecheck          # tsc --noEmit
bun run format             # biome format .
bun run lint               # bun scripts/lint.ts && bun scripts/check-file-size.ts ...
bun run schema-validation  # bun src/schema-check.ts
bun scripts/run-tests-cached.ts --suite fast
```

`bun run test:gate` and `bun run test` both run the full no-model suite
through the gated runner (`bun scripts/run-tests.ts`): they wait for the
tests-gate lease, honor the quarantine list and exit 126 when admission is
refused or times out. `bun run test:raw` (`bun test --parallel`) is the direct
form. Each test file runs under its
suite's `hangBoundSec` (`config/test-suites.json`); give a case its own
timeout only when timing is what it asserts.

The package-only fast-gate check is the slow-tier `package-gates` gate: from
the repository root, the wrapper exports the package to a bare temp dir,
installs from the lockfile, and runs the fast declared package scripts:

```bash
plugins/software-factory/scripts/gates.sh plugins/software-factory fast
```

`gates.sh all` matches promotion's full declared package scripts (the
same scripts promote runs on its clean export).

`gates.sh` takes an optional gate id (`typecheck`, `tests`, `format`, `lint`,
`schema-validation`, `fast` or `all`) for a package-only single-gate check.

Lint also runs the repository checks: the plugin manifest, prompt fragments
and prose, duplicate helpers, the interface lint, file size, the root install
(root `package.json` must match the plugin's runtime dependencies, and there is
no root `skills/` copy — skills ship only in `plugins/software-factory/skills/`),
and the doc-link check over the root README, `CONTRIBUTING.md`, `docs/` and
every plugin's README, `skills/` and `docs/`.

Typecheck, tests, format, lint and schema-validation all run green at head.
Biome runs once, uncapped, and fails on warnings as well as errors. A red the
recorded base gates do not list is yours to fix.

## Conventions

Repository conventions win over generic guidance. In this repo:

- Clean code is a result, not a stage: test real behavior (including edge
  cases and failure paths, never implementation mirrors or happy-path-only
  tests), and cover stated failure paths.
- Comments only for a non-trivial *why*: self-documenting names over comments,
  public interface apart from implementation.
- Smallest correct change at the seam; no speculative abstraction, no dead
  weight (delete, don't comment out), no TODOs, stubs, placeholders or fake
  success.
- Errors fail loudly at the boundary; never swallow (`catch {}` is forbidden).
- A cached suite (`scripts/run-tests-cached.ts`) reruns only when its dependency tree changes (`scripts/suite-inputs.ts`): its import closure, `test/helpers`, `test/setup`, `test/fixtures`, `config/`, `prompts/`, `schemas/` and the package setup. Anything else a test or the code under it reads by path (a spawned or bundled script, a copied or scanned tree, an asset) is declared under `reads` in `config/test-suites.json`, keyed by the reading file; an undeclared read replays a stale green.
- A test reads above `plugins/software-factory` only through a direct `treeFile("…")` call (`scripts/tree-file.ts`) with a literal path under `TREE_INPUTS` (`scripts/run-tests-cached-core.ts`): lint checks no other form, so any other read can replay green from the suite cache. Package code that reads above the package names the `TREE_INPUTS` entry in its `reads` declaration.
- Gates are the repo's own: the fast package scripts above, the `gates.sh`
  package-only fast-gate check (`package-gates`), plus the `.factory/repo.yaml`
  gate list. Document existing commands; do not invent new gates.
- Do not edit inside a running factory launch (`bootstrap/RUN-SELF.md`).
- No real harness, model or subscription names in `src/` or `test/`:
  `scripts/real-names-gate.ts` checks them against `config/real-names.json`,
  with no exempt directory. Harness names belong in the harness profiles
  (`config/harness/*.yaml`) and the run configs; verified harness behaviours
  live in `config/acpx-verify.md`. The price-source API endpoint is not a name
  and is never listed.
- Sessions, transcripts and run records never enter git.
- Never test content of config, prompt, or resource files: must be changeable w/o code changes. Schema-dependent prompt parts included with schema from single source of truth. Schema and size checks by linting. All prompt content overlayable resource files. Test schemas vs keys known to code: impossible to change schema w/o changing code. Single source of truth code-wise: not separate keys-known-to-code vs keys-known-to-test vs keys-in-schema vs keys-in-prompt.
- Prompts stay editable: no test pins prompt wording — no `toContain`/`toBe` on prompt sentences, no snapshots of shipped renders. Assert render mechanics (variables, includes, layer overrides) and kernel behavior, never prose. Fake harnesses route on step metadata, never on prompt text.
- Share prompt prose through includes. Lint flags 30 consecutive repeated words in the plugin and repo prompt sources, ignoring line wrapping and splitting at template tags.

## Changelog

Unreleased entries go in `CHANGELOG.unreleased/<task-slug>.md`, one brief md
per task; `CHANGELOG.md` is untouched in development and edited only in a
release PR. Entries are user-facing changes only, newest first when folded
into `CHANGELOG.md`. Fixes and internals: 3-5 words, only if salient;
incompatible changes (config, CLI): one short sentence and a link.

## Release

A release ships the `software-factory` plugin as a packed, self-contained
tarball: the plugin directory with the CLI scripts bundled into
`bin/factory.js` (Bun only, no `node_modules` at runtime), plus default
prompts, config, schemas, built dashboard assets, skills, plugin manifest and README.
The packed plugin must work from any directory and ship no file (skills, docs,
prompts, config) that links to or reads outside the plugin root.
`plugins/software-factory/scripts/pack-release.ts` writes
`dist/software-factory-<version>.tar.gz`. The repo root is also the published
install entry: `bun add -g github:szavadsky/agentic-factory` links `factory`,
and `omp plugin install github:szavadsky/agentic-factory` installs the omp
plugin from `plugins/software-factory/skills/`; keep the root package version
and runtime dependencies in sync with the plugin.

1. Maintainer writes the remaining `CHANGELOG.unreleased/<task-slug>.md`
   entries, then runs
   `bun plugins/software-factory/scripts/release-prepare.ts <version>`: folds
   `CHANGELOG.unreleased/*.md` into a new `## <version> — <YYYY-MM-DD>` section
   at the top of `CHANGELOG.md`, bumps `.claude-plugin/plugin.json` `version`
   and `package.json` `version` alongside it (source of truth; release tag
   `v<version>`), deletes the folded files and
   keeps `.gitkeep`.
2. Open a `Release` PR; CI gates its merge ref (PR merged into target),
   fails on an unclear merge, and needs no up-to-date branch.
3. Conflict-free admin-authored/admin-approved PRs auto-merge;
   `.github/workflows/release.yml` publishes the PR's prebuilt artifact,
   tags the merge commit `v<version>`, never rebuilds mutable `main`.
