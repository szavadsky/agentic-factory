# Contributing

An agentic software factory: an orchestration layer above coding harnesses.
The product lives in `plugins/software-factory` (TypeScript, Bun). Read
`INTENT.md` — the binding intent and its rationale — before changing design,
and `bootstrap/SELF-IMPROVE.md` for the operator runbook.

## Setup

Requires Bun and git. Nothing machine-specific (subscriptions, harnesses,
quota, paths outside the repo) is needed to build or test.

```bash
bun install --cwd plugins/software-factory --frozen-lockfile --silent
```

## Build / self-build

There is no compile step — the factory runs from source with Bun.
Self-build stays pinned: promote one commit to the pin the runs execute from
(every declared gate — typecheck, the no-model suite, format, lint and
schema-validation — on a clean export; the result is written to
`<pin>/gate.yaml`, and only an all-pass pin becomes `current`):

```bash
./bootstrap/promote.sh   # promotes HEAD; promotes a rev if given one
```

Running the factory from a pin, one bounded iteration per launch:

```bash
bun run $HOME/.local/share/factory/pins/current/bin/factory.ts run \
  --repo <path-to-this-repo> --goal self \
  --run-config <path-to-this-repo>/bootstrap/run/self.yaml --iterations 1
```

A launch reads its own pin's `gate.yaml` and refuses a pin whose record is
missing or red; `--pin-gate-override <reason>` launches it anyway and records
the reason in the run's records (see `bootstrap/RUN-SELF.md`).

## Gates

Run from the repository root; the wrapper copies the package to a bare temp
dir, installs, and runs the named gate, so what passes here passes at promote
(promote runs the same declared gates):

```bash
plugins/software-factory/scripts/gates.sh plugins/software-factory all
# or one gate at a time:
plugins/software-factory/scripts/gates.sh plugins/software-factory typecheck
plugins/software-factory/scripts/gates.sh plugins/software-factory tests
plugins/software-factory/scripts/gates.sh plugins/software-factory format
plugins/software-factory/scripts/gates.sh plugins/software-factory lint
plugins/software-factory/scripts/gates.sh plugins/software-factory schema-validation
```

Equivalents inside `plugins/software-factory/`:

```bash
cd plugins/software-factory
bun run typecheck        # tsc --noEmit
bun run test:gate        # bun scripts/run-tests.ts
bun run format           # biome format .
bun run lint             # bun scripts/lint.ts && bun scripts/check-file-size.ts
bun run schema-validation  # bun src/schema-check.ts
```

`bun test` runs the whole suite directly.

Lint also runs the repository checks: the plugin manifest, prompt fragments and
prose, duplicate helpers, the interface lint, file size, and the doc-link check
over the root README, `CONTRIBUTING.md`, `docs/` and every plugin's README,
`skills/` and `docs/`.

Typecheck, tests, format, lint and schema-validation all run green at head.
Lint gates only on errors: warnings do not gate until `lint-warnings` raises
the fixed rules to error. A red the recorded base gates do not list is yours
to fix.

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
- Gates are the repo's own: `gates.sh` above, plus the `.factory/repo.yaml`
  gate list. Document existing commands; do not invent new gates.
- Do not edit inside a running factory launch (`bootstrap/RUN-SELF.md`).
- No real harness, model or subscription names in `src/` or `test/`:
  `scripts/real-names-gate.ts` checks them against `config/real-names.json`, the
  omp adapter is the only exempt directory, and verified adapter behaviours
  live in `config/acpx-verify.md`. The price-source API endpoint is not a name
  and is never listed.
- Sessions, transcripts and run records never enter git.
- Never test content of config, prompt, or resource files: must be changeable w/o code changes. Schema-dependent prompt parts included with schema from single source of truth. Schema and size checks by linting. All prompt content overlayable resource files. Test schemas vs keys known to code: impossible to change schema w/o changing code. Single source of truth code-wise: not separate keys-known-to-code vs keys-known-to-test vs keys-in-schema vs keys-in-prompt.
- Prompts stay editable: no test pins prompt wording — no `toContain`/`toBe` on prompt sentences, no snapshots of shipped renders. Assert render mechanics (variables, includes, layer overrides) and kernel behavior, never prose. Fake harnesses route on step metadata, never on prompt text.

## Changelog

User-facing changes only, newest first in `CHANGELOG.md`. Fixes and internals: 3-5 words, only if salient; incompatible changes (config, CLI): one short sentence and a link.
