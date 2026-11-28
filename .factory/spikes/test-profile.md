# Spike: profile the HEAD suite and rank time and debloat targets

Verdict: suite time is 504 kernel launch/dispatch runs spread over 177 behavior files, each launch
costing ~550 git spawns (≈97% child-wait); file count, config tests and prompt tests are not the
time problem (per-file overhead ≈0.1s; all 23 config files sum to 95s loaded, ≈30s idle-est).
Test-level M3b work (deletes/merges/rewrites) can save ≈10–15s idle of the 1589s baseline (≈1%);
the structural lever is src-level git-spawn batching, outside M3b test scope. No test deleted or
rewritten in this task.

## 1. Profile

Method: fresh HEAD worktree (ebfe32b4) run, `bun test --parallel=12 --timeout=20000 --timings`,
per-file timings for all 469 files plus JUnit. `factory-task/full/*` branches not reused, per plan.
Box was loaded (concurrent worktrees): wall 438s vs 156.7s idle baseline, summed 5034.5s vs 1589s
baseline. Idle-est below = loaded × 0.316 (baseline ratio), anchored: operator-edit 46.6→14.7
(measured alone 15.1), merge-first-dispatch 16.3→5.1 (alone 4.0). Ranking by loaded time; alone
re-times vary up to 3× with box load, so idle-est is ±50%, good enough for verdict ordering.

- Shape: 2770 pass / 1 skip (omp.live, needs FACTORY_LIVE=1) / 1 fail (load flake, §6) across
  469 files; junit 2774 cases.
- Distribution: median 5.6s, p90 31.1s loaded; 50 files >30s (39.5% of summed), 81 >20s,
  171 >10s, 117 <2s. Top-10 share 10.2%: no single-file dominates; the mass is the 171
  launch-driven files.
- Floor: fastest files 0.07–0.11s loaded (pure-unit: acpx-transcript, register, plan-file,
  pricing, no-run-archive). Per-file isolate+preload overhead ≈0.1s: merging N files saves
  ≈N×0.1s summed, i.e. file count is a maintainability axis, not a time axis.
- Suite-wide drivers: 177 files hold 504 launch/dispatch call sites (expectLaunch,
  expectDispatch, runDispatch, runKernelScenario, runFirstLaunch/ClosingLaunch, launch);
  333 inline `mkdtempSync` sites in 178 files; 28 spawn-bearing files; 35 sleep-bearing files.
- Spawn cost (strace, 1-test KERNEL0 file alone): 548 execve, 97.5% of traced time in wait4.
  A full scenario ≈10–16s alone; git-remote backends cost more (merge-folder 17.3s loaded vs
  merge-git-repo 52.8s loaded: bare-repo/push/pull ≈35s loaded ≈11s idle per scenario).

## 2. Slowest files, ranked, with cause

Cause archetypes: (L) N kernel launch/dispatch runs × ≈2–5s idle each (≈550 git spawns per
full scenario); (G) real gate-subprocess sleeps; (S) out-of-process lint spawns over fixture
trees. All verdicts keep (observable-behavior coverage) except §2.1 rewrites.

| # | loaded | idle-est | file | launches | cause |
|---|---:|---:|---|---|---|
| 1 | 62.9s | 19.9s | test/kernel/scenario3.test.ts | 6× expectLaunch | L: six full launches, 2 tests |
| 2 | 54.2s | 17.1s | test/kernel/steer-scenarios.test.ts | 2× runDispatch | L: multi-turn steer scenarios |
| 3 | 54.1s | 17.1s | test/kernel/task-catalogue.test.ts | 5× expectLaunch | L: catalogue flows |
| 4 | 52.8s | 16.7s | test/kernel/store-backends-merge-git-repo.test.ts | 1× KERNEL0 | L: full scenario + git-remote ops, 1 test, 70 lines |
| 5 | 50.6s | 16.0s | test/kernel/store-backends-store-conflict.test.ts | 3× expectLaunch | L: conflict-matrix launches |
| 6 | 49.9s | 15.8s | test/kernel/intent-change.test.ts | 3× runDispatch | L |
| 7 | 49.8s | 15.7s | test/kernel/resume-terminal.test.ts | 5× expectDispatch | L: resume flows |
| 8 | 48.2s | 15.2s | test/kernel/session-compact-timing-and-cost.test.ts | 7× runDispatch | L: 7 dispatches, no sleeps in file |
| 9 | 46.6s | 14.7s | test/kernel/steer-holds.test.ts | 7× runDispatch | L |
| 10 | 46.6s | 14.7s | test/kernel/store-backends-operator-edit.test.ts | 1× KERNEL0 | L: full scenario, 1 test, 41 lines |
| 11 | 45.9s | 14.5s | test/kernel/hard-death-relaunch.test.ts | 3 expectDispatch + 6 launch refs | L: relaunch matrix |
| 12 | 44.9s | 14.2s | test/kernel/merge-conflict-steward-2.test.ts | 4× runDispatch | L |
| 13 | 44.2s | 14.0s | test/kernel/steer-window.test.ts | 3 launch + 2 runDispatch | L (alone 8.3s; debounce overridden, no 60s waits) |
| 14 | 43.2s | 13.7s | test/kernel/dev-cicd-concern-pipeline-spike.test.ts | 2× runDispatch | L |
| 15 | 43.2s | 13.7s | test/kernel/primary-failure-latch.test.ts | 3× runDispatch | L |
| 16 | 42.8s | 13.5s | test/kernel/concerns-funnel-2.test.ts | 6× runDispatch | L |
| 17 | 42.5s | 13.4s | test/kernel/boundary-session.test.ts | 8 expectLaunch + 3 expectDispatch | L: most launches per file in top 25 |
| 18 | 42.4s | 13.4s | test/kernel/steer-routing.test.ts | 6× runDispatch | L |
| 19 | 42.4s | 13.4s | test/kernel/flow.test.ts | 7× runDispatch | L |
| 20 | 41.7s | 13.2s | test/kernel/store-backends-landing.test.ts | 1× KERNEL0 | L: 1 test, 42 lines |
| 21 | 41.5s | 13.1s | test/kernel/resume-gate.test.ts | 4× expectDispatch | L |
| 22 | 40.0s | 12.6s | test/kernel/resume-iteration.test.ts | 5× expectDispatch | L |
| 23 | 39.6s | 12.5s | test/kernel/steer-held-note.test.ts | 8× expectLaunch | L |
| 24 | 39.0s | 12.3s | test/kernel/boundary-pack.test.ts | 2 launch + digests | L |
| 25 | 38.5s | 12.2s | test/kernel/flow-review.test.ts | 8× runDispatch | L |

26–50, same archetype L (launches in parens): budget-drain 38.3 (7), scenario4 37.9 (2+5),
resume-repair-damaged-task 37.3 (2), flow-review-continuation-carry 37.0 (6), plan-check 36.7 (4),
saga-chain 36.0 (2), integration-e2e 35.8 (10+4+scripts), merge-conflict 35.7 (5),
merge-conflict-parks 35.1 (2), intent-source 33.8 (2), spike-report-check 33.6 (6),
merge-conflict-steward-3 33.4 (6), merge-same-repo 32.9 (1× KERNEL0), merge-conflict-steward
32.5 (6), dev-cicd-concern-dispatch 32.2 (6), flow-fix-round-follow-up-modes 32.2 (6),
saga-e2e 31.9 (2+2), steer-architect-routing 31.8 (5), front 31.4 (7), steer-routing-pm 31.4 (4),
scenario7 31.3 (3), steer-architect-routing-2 31.1 (6), base-sync 31.0 (7), merge-gate-retry
30.6 (4), gate-parallel 30.3 (G: real `sleep 0.4` gate scripts ×6 concurrency tests).
Time per launch/dispatch ≈5–12s loaded, ≈2–5s idle-est; tiny files in the top 50 (41–70
lines) prove cost is launches, not test count.

### 2.1 Slow-file rewrites (the only test-level time wins)

- test/scripts/lint-ratchet.test.ts, 29.1s loaded / ≈9s idle: 6 out-of-process lint runs over
  fixture trees (spawn×6, mkdtemp×8). Rewrite to in-process lint calls; saves ≈5s idle.
- test/kernel/gate-parallel.test.ts, 30.3s / ≈9.6s idle: real `sleep 0.4` gate scripts plus
  `sleep 0.05` probes across 6 tests. Rewrite with fake clock or shorter sleeps; saves ≈4s idle.
- KERNEL0 family (6 files, 241.9s loaded / ≈76s idle): merge-git-repo, merge-same-repo,
  merge-folder, operator-edit, landing, store-conflict. Keep: each backend needs its scenario
  run; merging files removes no runs. The ≈11s-idle git-remote premium per scenario is a
  src-level git-batching lever, not a test lever.
- Everything else in the top 50: keep. Cost per file ≈ launches × launch cost; fewer launches
  per file means less behavior coverage. No sleeps, no redundant runs found (spot-checked
  session-compact, steer-window: waits overridden or absent).

## 3. Configuration-testing files: verdicts

23 files. Files that pin shipped defaults/contents (config `toBe` on literals) break on
intentional changes without testing behavior; files that exercise refusal/validation or run
flows are behavior and stay. All are cheap (sum 95.6s loaded ≈30s idle), so verdicts are
about false-breakage, not seconds.

| file | loaded | verdict | why + saving |
|---|---:|---|---|
| test/kernel/config.test.ts (500 ln, 20 tests) | 1.7s | rewrite (partial delete) | ~half the tests pin shipped content (`ships the intent catalogue`, `ships the promote barrier`, QA-step placement, spike implement turn) with literal `toBe`; ~half test refusal behavior (keep). Delete the ships-tests; saves ≈0.5s idle + ends default-change breakage |
| test/kernel/config-three-layers.test.ts (451 ln) | 0.9s | rewrite (partial delete) | same split: `names a prompt and alias for every boundary step`, `declares the architecture flow`, `defaults concurrency…`, `bounds per-slug amends, default 1` pin content (delete); `refuses…` tests are validation behavior (keep). ≈0.3s idle |
| test/kernel/config-three-layers-2.test.ts | 0.6s | keep | overflow of the above; keep whichever half survives the rewrite |
| test/kernel/config-dag.test.ts + config-dag-2.test.ts | 0.7+0.5s | keep | DAG validation behavior (cycle/refusal), not defaults |
| test/kernel/config-manifest.test.ts | 0.8s | keep | workspaceRoot resolution behavior |
| test/kernel/config-run-config-extends.test.ts | 0.3s | keep | extends-resolution behavior |
| test/kernel/run-config-sample.test.ts (45 ln, 1 test) | 0.4s | merge into run-config-fixtures.test.ts | pins sample wallMinutes/priceIds; same seam as fixtures file. ≈0s (0.1s overhead) |
| test/kernel/run-config-fixtures.test.ts | 11.4s | keep | price/fixture consistency behavior |
| test/kernel/coding-rules-config.test.ts | 2.2s | keep | render/routing behavior |
| test/kernel/boundary-flow-config.test.ts | 15.6s | keep | runs flows, asserts steps (behavior despite the name) |
| test/kernel/repair-config.test.ts | 5.1s | keep | prompt-routing behavior via harness.calls |
| test/kernel/park-routes-config.test.ts | 0.4s | keep | route-resolution behavior |
| test/kernel/store-backends-config.test.ts (478 ln, 31 tests) | 15.7s | keep | backend-selection behavior, not default-pinning |
| test/kernel/pm-flow-config.test.ts | 12.9s | keep | flow behavior via runDispatch |
| test/kernel/schema-validation.test.ts | 5.1s | keep | validation behavior |
| test/prompts-config-and-defaults.test.ts | 3.0s | keep | var-rendering unit behavior (cheap) |
| test/harness/acpx-config.test.ts | 0.6s | keep | adapter config behavior |
| test/harness/compaction-config.test.ts | 2.0s | keep | compaction behavior |
| test/cli/bootstrap-dispatch-defaults.test.ts (63 ln) | 0.1s | keep | default-pinning but 0.1s; delete saves nothing, keep as spec |
| test/cli/schemas.test.ts | 1.7s | keep | CLI schema behavior |
| test/cli/validate-run-config.test.ts (42 ln) | 1.7s | keep | validate-command behavior (mergeable by size, but seam differs from fixtures; keep) |
| test/scripts/plugin-manifest.test.ts | 12.2s | keep | manifest-gate behavior (2 spawns) |

Config verdict savings: ≈1s idle total. Value is fewer false breaks on default changes.

## 4. Internals-over-behavior files: verdicts

- Prompt-prose family (render prompt text, assert on prose/snapshots): changing a word breaks
  tests without changing runtime behavior. Thin to contract-minimal (render-smoke + variable
  coverage + budgets), delete prose-pinning assertions (`toContain("What is achieved goes in")`,
  `toMatchSnapshot` on role text).

| file | loaded | verdict |
|---|---|---|
| test/kernel/prompts-snapshot.test.ts | 4.4s | rewrite: keep placeholder-coverage + budget tests, delete prose `toContain`/snapshots |
| test/kernel/prompts-snapshot-follow-ups.test.ts | 3.7s | rewrite: same thinning |
| test/kernel/prompts-snapshot-prompt-single-definitions.test.ts + -2 | 2.6+0.1s | rewrite: same thinning |
| test/kernel/prompts-snapshot-prompt-structure.test.ts | 2.4s | rewrite: same thinning |
| test/kernel/prompts-snapshot-fix-dispositions-carry.test.ts | 5.3s | rewrite: same thinning |
| test/kernel/prompts-snapshot-review-findings-carry.test.ts | 3.9s | rewrite: same thinning |
| test/kernel/prompts-snapshot-spike-prompt.test.ts (492 ln) | 4.0s | rewrite: same thinning |
| test/kernel/prompts-snapshot-task-size.test.ts | 1.8s | rewrite: same thinning |
| test/kernel/multirepo-prompts.test.ts | 4.6s | rewrite: keep snapshot file contract, drop prose pins |
| test/kernel/prompts-subarchitects-harness.test.ts (89 ln) | 1.3s | keep (harness wiring, not prose) |
| test/kernel/context-pack-prompt-fragments.test.ts | 0.9s | keep (fragment wiring) |
| test/kernel/prompt-fragment-overrides.test.ts | 3.8s | keep (override behavior) |
| test/kernel/prompt-overlay-layers.test.ts | 3.5s | keep (layer behavior) |
| test/kernel/prompt-vars.test.ts | 3.2s | keep (pure unit) |
| test/kernel/prompts-env-notes.test.ts | 15.4s | keep (launch-driven behavior) |
| test/kernel/agent-turn-prompt-size.test.ts | 4.3s | keep (budget guardrail) |
| test/kernel/relaunch-prompt.test.ts (62 ln) | 0.9s | keep |
| test/prompts.test.ts (494 ln) | 6.6s | keep (root prompt contract) |
| test/prompts-outcome-example-scalars.test.ts (60 ln) | 1.4s | merge with prompts-outcome-repairs into one prompts-outcome.test.ts (≈130 ln) |
| test/prompts-outcome-repairs.test.ts (68 ln) | 2.3s | merge (same) |
| test/cli/prompts.test.ts | 7.4s | keep (CLI behavior) |

  Prompt rewrite savings ≈2s idle; value is fewer prose-change breaks, not seconds.

- Pure-unit files (≈95: derive-*, pricing, dashboard, progress, report-view, acpx-classify,
  omp-classify, …): keep all. They test deterministic transforms, run in the <2s band
  (117 files), and are the cheapest coverage in the suite. No internals-to-behavior rewrite
  pays: behavior tests already exist above them and the units cost ≈0.
- Meta tests (test/scripts/* except lint-ratchet, test/reachability, test/package-boundary,
  test/scripts/ci-workflow, prompt-lint, prompt-prose-lint, real-names-gate, shell-lint,
  doc-links, gates-cleanup, run-tests): keep. They test the gates themselves; all ≤17.7s
  loaded except lint-ratchet (§2.1). run-tests.test.ts spawns nested runners but costs 3.7s.
- Split families (-2…-6, 45 files: derive×6, preflight×6, plan-check-checker×6, context-pack×4,
  pm-turn-reconciliation×4, steer-holds×3, …): keep split. Parents sit at 400–494 lines; every
  split-back sum exceeds the 500-line lint cap (checked: closest pair
  acpx-zero-usage-classification 443+63=506). The cap structurally forces the file count.

## 5. Duplicated helper/setup code: verdicts

- 333 inline `fs.mkdtempSync(path.join(os.tmpdir(), …))` sites in 178 files (§8 full list):
  verdict merge — adopt one shared `makeTmp(prefix)` (auto-registered with
  `removeAtFileEnd`, with `createTmpRepo`'s TMPDIR normalization: inline sites skip the
  `.factory`-TMPDIR guard that head-guard path math needs). Saves ≈0s (same syscalls);
  value is 333 fewer cleanup sites plus the TMPDIR-correctness fix. No hand-rolled `git init`
  exists in test files (0 hits): git setup already goes through createTmpRepo/makeGoal/
  setupFlowRepo (251 files). Helper reuse is otherwise healthy: kernel/helpers.ts 371
  importers, e2e-helpers 88, tmp-repo 63, validate 64.
- Tiny-file merge clusters (each cluster fits ≤500 lines; per-file overhead ≈0.1s so savings
  are ≈0.1s per file removed — maintainability, honest total ≈1s idle):
  - store-backends-{operator-edit 41, landing 42, steer 55, merge-folder 57, merge-git-repo
    70, merge-same-repo 79} → keep separate (each runs a full KERNEL0 scenario; merging
    just concatenates slow runs and risks the 20s default timeout — they carry `60_000`
    timeouts today). Exception to the size rule, for cause.
  - resume-guards-{goal-hold 60, turn-budget 69, wall-budget 70} + usd-budget → merge into
    one resume-guards.test.ts (≈300 ln).
  - prompts-outcome-{scalars 60, repairs 68} → merge (§4).
  - context-pack-{collapsed 105, parks 101, prompt-fragments 107} → merge into one
    context-pack-fragments.test.ts (≈310 ln).
  - {no-run-archive 10, clean-env.test 5, optional-locks 26, usage 29} → keep: different
    dirs/seams, 0.1s each; merging across areas buys nothing.
  - Remaining sub-100-line files (gate-load 52, progress 58, relaunch-prompt 62,
    gate-handoff 68, summary-done-debt 69, repro-e13 70, intent-diff 74, epic-summaries 78,
    advisory-merge-checks 80, repair-config 81, records-and-fingerprint 81, log-level 82,
    variables 53, run-config-sample 45, …): merge opportunistically only within the same
    area and seam during M3b; no forced merges (each ≈0.1–0.5s).

## 6. Flake observed (for flake-hunt, not M3b)

- test/kernel/merge-first-dispatch.test.ts "serves a ready merge…": failed in the loaded
  suite (16.3s, `FakeHarness: no scripted turn for request 8 (…step "pm")`), passes alone in
  4.0s on the unmodified tree. Fallback handlers cover only implement/qa/review, so any
  PM routing under slow turns throws: load-induced, test-hardness cause. Same tree passes
  base gates → flake, not regression.
- test/kernel/store-backends-operator-edit.test.ts failed under strace (64s, timing
  distortion), passes normally: timing-sensitive, noted, not a verdict input.
- Acceptance gate rerun (550s wall, --parallel=10): 3 more load flakes on the unmodified
  tree, all timing-sensitive, none a behavior failure. scenario8 "drains on the iteration
  wall limit" and budget-drain "leaves dispatch unchanged when no limit is configured"
  both passed on the gate's own rerun. steer-debounce "claims three steers…" failed its
  wall-clock bound (droppedAt spread 5692ms vs DEBOUNCE_MS 4000,
  test/kernel/steer-debounce.test.ts:70,142) while every behavior assertion in the same
  test passed (one PM turn, all steers routed, all tasks merged). All three are
  load-induced timing flakes for flake-hunt; no verdict input.

## 7. Savings rollup and M3b mapping

Idle-est savings (baseline 1589s summed): lint-ratchet rewrite ≈5s, gate-parallel rewrite
≈4s, config ships-test deletes ≈1s, prompt-prose thinning ≈2s, tiny-file merges ≈1s,
run-config-sample merge ≈0s, makeTmp adoption ≈0s. Total ≈10–15s (≈1%). Wall impact is
smaller still (parallel). M3b tasks map 1:1: config-testing deletions (§3 rewrite rows),
internals-to-behavior rewrites (§4 prompt rows — thinned, not behavior-rewritten, since
behavior coverage already exists above), shared helpers (§5 makeTmp + merge clusters),
scenario flows (no change: KERNEL0 family kept, §2.1). Each M3b done-when (wall and summed
below this report's baseline with behavior coverage kept) holds trivially for deletions and
needs no new coverage for keeps. The >10× lever — git-spawn batching in src (550
spawns/scenario, 97.5% child-wait) — is a src change, flagged as architect concern, not M3b.

## 8. Appendix: method and full lists

- Commands (from plugins/software-factory): full profile `bun test --parallel=12
  --timeout=20000 --timings /tmp/tp-head/timings.json --update-timings --reporter=junit
  --reporter-outfile=/tmp/tp-head/junit.xml` (438s wall loaded, 2770/1/1); strace
  `strace -f -e trace=process -c bun test test/kernel/store-backends-operator-edit.test.ts`
  (548 execve); alone re-times for scenario3 (9.9s), steer-window (8.3s), operator-edit
  (15.1s), merge-first-dispatch (4.0s pass).
- Suites totals: 469 files, 139,602 test lines (avg 297), 2774 junit cases; 500-line lint cap
  (scripts/check-file-size.ts LIMIT=500) forces the 45 split files.
- Inline-`mkdtempSync` files (178, verdict §5 — shared makeTmp), grouped:
  - cli (11): bootstrap-dispatch-defaults, bootstrap-dispatch, cli, lock, log-level,
    promote, prompts, records, schemas, shakedown, variables
  - root (9): env-allowlist, fake-harness, git-exec, package-boundary, proc,
    prompts-config-and-defaults, prompts-outcome-repairs, prompts, records-and-fingerprint
  - git (2): commit-and-guard, merge
  - harness (25): acpx-config, acpx-liveness, compaction-config, crash-details,
    frontmatter-lsp, live/omp.live, omp-alias-usage, omp-auth, omp-bad-frame, omp-caps,
    omp-fallback, omp-glitch-text, omp-lsp, omp-overlay, omp-probe, omp-resume, omp-runtime,
    omp-subagent-usage, omp-timeout, omp-tools, omp-usage, sandbox-e2e, sandbox-nested-state,
    sandbox-records, sandbox
  - kernel (122): agent-bounded-repairs, agent-delivery-guard-2, agent-delivery-guard,
    agent-live-outcome-settle, agent-repair-findings-and-launch-kinds, agent-repair-reply-wins,
    agent-rescue-turn, agent-timeout-usage, agent-turn-outcome-delivery-2,
    agent-turn-outcome-delivery, agent-turn-prompt-size, agent-unfinished-turn, agent,
    architect-turn-share, artifact-lsp, base-red-signatures-inherited-red, base-red-signatures,
    boundary-serialize, cause, cleanliness, coding-rules-config, config-manifest,
    config-run-config-extends, config-three-layers-2, config-three-layers, config,
    dashboard-triage, digest, epic-summaries, flow-delivery-gate-flake-re-run, flow-delivery,
    flow-review, friction-metrics-replay, gate-export, gate-findings-preexisting, gate-findings,
    gate-parallel, gate-processes, gate-tree-cache-setup, gate-tree-cache, gates, glitch-turns,
    hold-read-pure, infra-agent, infra-handling, infra-verdict-routing, infra-verdict,
    inherited-red-attributed, integrate, intent-slugs, intent-status, mailbox, merge-gate-retry,
    metrics-incidents-tables, metrics-incidents, metrics-iteration, metrics-record-cost-truth,
    metrics-repro, metrics, multirepo-prompts, multirepo-tree-keys, multirepo-worktrees,
    openrouter, outcome, pack-hashes, park-routes-config, pin-gate, plan-diff-pm, plan-file,
    plan-review-history, pm-over-plan-scopes, pm-turn-reconciliation-2, pm-turn-reconciliation-3,
    pm-turn-reconciliation-4, pm-turn-reconciliation, pm, preflight-6, preflight-artifact-lsp,
    presets, pricing-priced-metrics-and-summary-2, pricing-priced-metrics-and-summary,
    promote-gate, prompt-fragment-overrides, prompt-overlay-layers, prompts-snapshot-follow-ups,
    qa-catch-sampling, quota-persist, quota-pool-probe, record-index, repro-e1,
    run-config-fixtures, run-config-sample, run-log, saga-reminder, schema-validation,
    semaphores, sessions, shell-gate-evidence, shutdown, spike-report-check, status-cost-split,
    status-summary, status, steer-held-note-drain, store-backends-config, store-concurrency,
    store, summary-done-debt, summary, task-catalogue, task-read-pure, tasks-unreadable,
    test-runtimes-merge, test-runtimes-pack, test-runtimes, validate-cmd, waste-accounting,
    waste-quota, waste-spike-proposals, waste-summary, waste-timeout-reruns, worktree-sweep
  - scripts (8): doc-links, gates-cleanup, lint-ratchet, plugin-manifest, prompt-lint,
    prompt-prose-lint, real-names-gate, run-tests
  - setup (1): hermetic-guard
  (all under test/ with .test.ts suffix; 11+9+2+25+122+8+1 = 178. live/omp.live is skipped
  without FACTORY_LIVE=1.)
