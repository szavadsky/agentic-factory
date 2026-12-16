# Changelog

User-facing changes, newest first. Formerly `agentic-swarm`. Dates are when the change landed; there are no tagged releases.

## 2026-12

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
- **Breaking:** the `software-builder` plugin is removed; use `software-factory` ([3457b0c](https://github.com/szavadsky/agentic-factory/commit/3457b0cc3)).
- **Breaking:** the v2 engine is replaced by a new kernel with acpx, omp and opencode harness adapters. v2 flows, schemas and prompts are gone, so v2 configs and run state do not carry over ([e5b41c4](https://github.com/szavadsky/agentic-factory/commit/e5b41c461)).
- `software-factory` v2: TypeScript engine, CLI, omp adapter ([81cf7cb](https://github.com/szavadsky/agentic-factory/commit/81cf7cb12)).

## 2026-07

- `software-builder`, an omp plugin: plan, implement, check and commit agents, `goal-flow` command, task-spec validation ([5910580](https://github.com/szavadsky/agentic-factory/commit/591058045)).
