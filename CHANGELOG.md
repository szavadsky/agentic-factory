# Changelog

User-facing changes, newest first. The repository was `agentic-swarm` (plugin `software-builder`) until it became `agentic-factory` (plugin `software-factory`). Dates are when the change landed; releases are version-tagged from 2.0.0.

<!-- Do not edit during development. Add CHANGELOG.unreleased/<task-slug>.md (one brief md per task: user-facing line, same style rules as below). This file is edited only in a release PR (release-prepare). -->

## 2.0.0 — 2026-12-17

- **First official release.** The `software-factory` plugin ships as a packed, self-contained tarball (bundled CLI scripts plus default prompts, config and skills); `factory unpack` writes those defaults into a repo's `.factory/` as a starting point to edit.
- A PR labeled `Release` cuts the release: after its checks pass it auto-merges, and the release workflow tags `v<version>` and publishes the tarball.
- This is the v2-kernel engine: bounded goal iterations over acpx, omp and opencode harnesses, tasks in git worktrees behind declared gates, QA and review. Pre-kernel configs and run state do not carry over.

## 2026-12

- Context caps; flaky-debt deduplication.
- omp crash records carry the omp log error; an output-spool crash relaunches with a redirect-output note ([#37](https://github.com/szavadsky/agentic-factory/issues/37)).
- INTENT.md split into a central index plus intent/ area files.
- Windows support, macOS CI ([#23](https://github.com/szavadsky/agentic-factory/pull/23)–[#35](https://github.com/szavadsky/agentic-factory/pull/35)).
- Leaner prompts, per-step timeout tiers ([#12](https://github.com/szavadsky/agentic-factory/pull/12), [#26](https://github.com/szavadsky/agentic-factory/pull/26), [e9d08d8](https://github.com/szavadsky/agentic-factory/commit/e9d08d8b1)).
- Multi-repo groundwork ([0ca7f7d](https://github.com/szavadsky/agentic-factory/commit/0ca7f7d3c)).

## 2026-11

- **Breaking:** run config `limits.concurrency` is rejected; declare `semaphores` instead ([deb0d3c](https://github.com/szavadsky/agentic-factory/commit/deb0d3c85)).
- Dependabot, CI ([#1](https://github.com/szavadsky/agentic-factory/pull/1)).
- `self-improve` plugin ([064f50e](https://github.com/szavadsky/agentic-factory/commit/064f50eea)).
- A launch now refuses a pin whose gate record is missing or red; `--pin-gate-override <reason>` bypasses it ([2e5f0a1](https://github.com/szavadsky/agentic-factory/commit/2e5f0a1ac)).
- Canary command, binary-artifact flow.
- `INTENT.md` replaces `manifesto.md` ([324591029](https://github.com/szavadsky/agentic-factory/commit/324591029)).
- **Breaking:** deprecated `software-builder` plugin removed; use `software-factory` ([3457b0c](https://github.com/szavadsky/agentic-factory/commit/3457b0cc3)).
- **Breaking:** the v2 engine is replaced by a new kernel with acpx, omp and opencode harness adapters. v2 flows, schemas and prompts are gone, so v2 configs and run state do not carry over ([e5b41c4](https://github.com/szavadsky/agentic-factory/commit/e5b41c461)).
- `software-factory` v2 starts replacing `software-builder`: TypeScript engine, CLI, omp adapter ([81cf7cb](https://github.com/szavadsky/agentic-factory/commit/81cf7cb12)).

## 2026-09

- `software-builder` multi-agent dev process documented ([ed95190](https://github.com/szavadsky/agentic-factory/commit/ed9519008)).

## 2026-07

- Analysis-driven tuning, goal-execution fixes ([13ef346](https://github.com/szavadsky/agentic-factory/commit/13ef34603), [09b023f](https://github.com/szavadsky/agentic-factory/commit/09b023f60)).
- Task specs become a validated YAML contract ([1a1cbde](https://github.com/szavadsky/agentic-factory/commit/1a1cbdef9)).
- Stricter verification: no workarounds, checker gates commits ([3f0dca3](https://github.com/szavadsky/agentic-factory/commit/3f0dca387)).
- Mentor and infra agents ([86cdf01](https://github.com/szavadsky/agentic-factory/commit/86cdf0190)).
- `software-builder`, an omp plugin (`--plugin-dir`): plan, implement, check and commit agents, `goal-flow` command ([5910580](https://github.com/szavadsky/agentic-factory/commit/591058045)).
