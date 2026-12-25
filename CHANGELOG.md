# Changelog

User-facing changes, newest first. The repository was `agentic-swarm` (plugin `software-builder`) until it became `agentic-factory` (plugin `software-factory`). Dates are when the change landed; releases are version-tagged from 2.0.0.

<!-- Do not edit during development. Add CHANGELOG.unreleased/<task-slug>.md (one brief md per task: user-facing line, same style rules as below). This file is edited only in a release PR (release-prepare). -->

## 2.2.0 — 2026-12-25

- **Breaking — custom process files:** each flow step now accepts only the outcome fields of its schema. Add `schema: implement` to a producer step of your own that reports replies, a change summary or a CI concern, and give a QA or review step a schema with its verdict; the shipped defaults already comply ([#105](https://github.com/szavadsky/agentic-factory/pull/105)).
- **Breaking — prompt overlays:** guard optional variables with `defined(X)`; the prompt check no longer accepts `X is defined` ([#100](https://github.com/szavadsky/agentic-factory/pull/100)).
- **Launch stops only on real prompt faults:** a prompt that does not exist, or can never render (syntax error, missing include, unknown variable), refuses the launch and names the file; `factory validate` catches missing prompts too. A problem that depends on a configured value only warns, so a sound setup is no longer blocked.
- **Fewer wasted agent turns:** QA finishes only after writing its verdict, agents are told only the choices their turn accepts, a stray concern `dismiss` outside review is ignored instead of rejecting the result, and a broken or empty field-description overlay falls back to the shipped text.
- **Cleaner PM backlog:** the PM closes concerns about gaps nothing can produce instead of filing tasks, can act on concerns that mention the factory's records folder, and no longer gets false "task file edited" reports from its own check.
- **Contributors:** run tests with `bun run test` (one hang limit per suite); lint now catches a stale root `skills/` or `package.json`, and test inputs missing from the cache, before CI does.

## 2.1.1 — 2026-12-24

- **Breaking:** prompt overlays — the architect/PM and delivery families complete the foundation shape (static instruction first, then a definitions block of short names) and full prompt-contract coverage (the temporary unmigrated-tops list is removed, so the check now applies to every shipped top and message); the new `pm-mode` message template, with a size budget, replaces `top/initial/pm`/`top/resumed/pm` mode overlays (move customizations to a `top/messages/pm-mode` overlay); the `done_allowed` prompt variable and the `outcome/outcome`/`rules/task-frontmatter` fragments are removed; definitions blocks can pull shared declarations with `- {% include 'definitions/<name>' %}`; a lost implementer session resumes via the new `top/resumed-denovo/implementer` prompt; and self-improve installs must copy `prompts/include/` with the top files, not tops alone.
- The prompt contract now flags an undefined upper-case name inside a longer code span, such as `git -C CHECKOUT log`; list real literals in `config/prompt-literal-names.json`.
- The test-cache lint now fails when a test reads a tree file above the package that no suite cache key covers — a `treeFile()` path, an `INTENT.md` link target, a tracked `.sh` file, or a read hidden behind an aliased `treeFile` import, a `treeFile` value, or a `FACTORY_TREE_ROOT` path — so an edit there can no longer replay green.

## 2.1.0 — 2026-12-23

- **Breaking:** containment snapshot checks are removed — agents are no longer policed for writes outside their worktree, `repo.containment` is rejected by strict validation, and a turn that ends on another branch settles mechanically onto its task branch ([#79](https://github.com/szavadsky/agentic-factory/pull/79)).
- **Breaking:** turn context maps are replaced by a stable per-turn launch folder (manifest, prepared context files and a step validation command) read-write to the turn while kernel records stay read-only or masked; resumed agents receive a diff file for every referenced file changed since the last delivered launch, turns outside `recordsGrant` see redacted record copies instead of the records root, and a step's next turn starts on the fallback leg that holds its session ([#83](https://github.com/szavadsky/agentic-factory/pull/83)).
- **Breaking:** `factory accept-sync-drop` is removed; a goal change a task no longer carries is now a one-line note for its next author or reviewer ([#87](https://github.com/szavadsky/agentic-factory/pull/87)).
- **Breaking:** front, intent, infra, digest, pack-preparer, scout, steward and self-improve assessment/review prompts use the foundation shape (instruction plus schema-defined fields); launch-cause text moves into the `intent-annotate`, `intent-carry`, `infra-incident`, `steward-red-gate` and `digest-steer-repair` message templates, the `annotate`, `pack_heading`, `review_label` and `review_id` overlay variables and the resumed `front-type`/`steward` variants are removed, and the default process grants records read-only to the `digest` scout ([#90](https://github.com/szavadsky/agentic-factory/pull/90)).
- Install from the repo in one line with Bun: `bun add -g github:szavadsky/agentic-factory` links the `factory` CLI, and `omp plugin install github:szavadsky/agentic-factory` installs the omp plugin from the root skills mirror; the released tarball remains available.
- Launch prunes global acpx session records and companion files older than 48 hours (`sessions.acpxRetentionHours`), honors `GIT_CEILING_DIRECTORIES` for launch-root discovery, leaves no empty directories behind on `validate` or pre-flight, and carries pre-turn acceptance facts, while `factory validate --acceptance <file>` reports the same post-turn findings as the kernel, rejects `upscope` from goal-level turns, warns on prompt-contract findings and accepts several files per call.
- Fallback turns hold the called tier's slots, release the previous tier, try later live fallbacks, recheck pool exhaustion and operator stop before queued starts, end an acpx turn that receives only provider retry notices at the no-progress tier instead of holding its seat, and keep the next turn on the session's leg; STOP lets in-flight turns settle and repairs keep the session tier.
- Resumed tasks with unreadable task or hold files get up to `limits.resumeRepairTurns` (default 2) PM repair turns before stopping `launch-bound`; replacement tasks declare superseded slugs with `replaces: [<slug>]`.
- Restart recovery measures and bounds phases, reclaims abandoned temp files and scratch directories, detaches released launch-lock ledgers, rolls back interrupted PM turns, reports failed status snapshots without failing the turn or launch, and store writes skip background git maintenance.
- Landing and branch handling finish approved work whose branch already matches the goal head, send other landing failures to the decider, keep synced deliberate deletes, heal detached task worktrees at setup and pre-flight, and route branch-switching turns to the decide turn; verdict turns that edit the tree raise a `verdict-edit` signal before landing; milestone dependencies ignore cancelled members.
- A single prompt contract check replaces the separate prompt lints over shipped budgets and effective launch layers, flags overlays pasting prepared inputs, warns on over-budget overlays and missing or unrenderable field files, and feeds variable inventories and include summaries in `factory prompts --dry-run`; prompt-contract findings and a red gate-record pin warn at launch instead of refusing (a missing or unreadable pin record and an unrenderable prompt still refuse), and `--pin-gate-override` is removed.
- Fast gates run directly in the dirty task worktree using installed dependencies with Bun 1.5.0 pinned in both manifests; package-only export and promotion parity moved to the slow `package-gates` gate, slow suites moved to dedicated `kernel-contracts`, `runtime-harness` and `cli-tooling` suites, gate/suite retry, slot, load and Windows budgets were retuned to cut load-sensitive reds, a timed-out, unstartable or host-killed gate reruns once alone before judgment, a flaky or slow CI/CD concern holds only its raising task, and a flaky exit-only gate quarantines as one failure.
- Repository LSP setup for omp, Claude Code, Zed and VS Code is schema-derived and Windows-portable; acpx adapter packages are optional dependencies resolved from `PATH` or the plugin's `node_modules/.bin`.
- Sandboxing is opt-in and off by default, infra faults retry by default under `limits.infraWaitSeconds` (default 600) with one operator message when spent, and the release workflow also reconciles on a five-minute schedule to publish a bot-merged Release.
- Windows compatibility: seam cleanup waits out slow process termination, native tree kills skip recycled pids, merge conflict guards scan only merge-touched paths, CRLF prompt overlays are tolerated, and task worktrees that cannot heal warn at pre-flight instead of blocking relaunch.
- Docs now keep intent area files under `docs/intent/` with design mechanics in `docs/DESIGN.md`; self-run and shakedown configs were rebound to current model pools, and the self-improvement flow adds a previous-run assessment, skips the merged-code review only when nothing landed since the last successful review, and launches from the checkout.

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
