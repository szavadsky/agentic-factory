# Spike: src-level git-spawn batching seam

Verdict: batchable without behavior change. Prototype on one scenario test saves 92 spawns (-9.5%) and 1.35 s wall (median, loaded) per 2-launch same-repo scenario; projected suite saving ≈ 14 K spawns (-5.8%), ≈ 50 s idle summed (~3% of the 1589 s baseline). The prototype lived on the spike branch for measurement only and was reverted; the tree carries no code diff.

## 1. Which spawn sites batch without behavior change

Measured with a temporary `FACTORY_GIT_TRACE` counter in `src/core/git/exec.ts:git` plus the identity probe (reverted after). Counts are deterministic across every run (965 × 7 baseline-mode, 873 × 6 proto-mode on scenario A; 488 × 2 / 460 × 2 on scenario B). Baseline gate (`FACTORY_SPIKE_MODE=baseline`, exact old paths) reproduces 965 + pass, so the toggle itself is faithful.

### Scenario A (same-repo KERNEL0): `test/kernel/store-backends-operator-edit.test.ts`, 2 launches

965 → 873 spawns (-92, -9.5%). Every non-batched verb count identical (status 189, add 90, commit 88, abbrev-ref 81, verify 60, merge-base 23, log 20): same turns, same commits, same landings; test passes.

| # | site | batch | saved |
|---|------|-------|-------|
| P1 | `src/kernel/store-backend.ts:landStoreCommitsWithReport` — 83 sequential `cherry-pick -x -X theirs <sha>` | one multi-commit pick per landing (chunked at 200); any failure → `cherry-pick --abort` (restores pre-batch state) + replay one-by-one through the unchanged per-sha path (empty-skip, CHERRY_PICK_HEAD + unmerged inspection, throw-or-record) | 83 → 3 = -80 |
| P2 | `src/core/git/commit.ts:commitAll` — `diff --cached --name-only -z --diff-filter=d` + `diff --cached --quiet` | one `diff --cached --name-status -z`: dirty = any entry; refusal = non-`D` entries, rename/copy scanning the new name only (`-z` orders old-then-new, `--name-only` carried new-only — verified empirically against a real rename) | 4 calls × 1 = -4 |
| P3+P4 | `src/kernel/flow-commit.ts:commitStep` — `headSha` + `taskTreeTuple` after every commit | single-repo: one `rev-parse HEAD HEAD^{tree}`; multi-repo keeps the old path; `sha ?? head` skips the re-resolve of a SHA commitAll already returned | -3 |
| P5 | `src/core/git/exec.ts:probeRepoIdentity` — 2 `git config` per fresh cwd | one `git config --local -z --get-regexp '^user\.(name|email)$'`, `key\nvalue\0` parse, last-wins per key, both non-blank (format, missing-key exit-1, and empty-value exit-0 edges verified empirically) | 10 → 5 = -5 |

P1 fallback path is proven, not just reviewed: the landing/conflict battery (`store-backends-config`, `store-backends-store-conflict`, 16 pass) fired 13 multi-picks with 7 aborts → replay, plus 8 single-sha `pickOne` calls. Full behavior battery in proto mode: 38 pass / 0 fail across 8 files (store-backends-config, store-conflict, containment-4, test/git/*, merge-first-dispatch, flow).

Production caveat: P4's `GitError` command string differs on the unborn-HEAD error path (`rev-parse HEAD HEAD^{tree}` vs `rev-parse HEAD`); keep the old error text by falling back to sequential calls when the pair fails.

### Scenario B (folder dispatch): `test/kernel/merge-first-dispatch.test.ts`, 1 dispatch

488 → 460 spawns (-28, -5.7%): P1 correctly no-ops (folder backend never lands; zero cherry-picks), P2 -13 (13 commitAlls), P3+P4 -9 (9 head/tree pairs), P5 -6. Test passes in both modes. The default backend is `folder` (`repo-schema.ts`), so B — not A — is the representative launch profile; same-repo scenarios are ≈ 10 of 504 launches (operator-edit, landing, merge-same-repo, store-conflict, steer, containment-3/4).

### Batchable by inspection (not prototyped)

- `syncBranch` (`worktree/sync.ts`): same-cwd `rev-parse HEAD` + `rev-parse --verify --quiet MERGE_HEAD` → one multi-arg rev-parse; `merge-base` stays (separate verb); the `status` clean-check is already skipped on the current-path early return.
- `worktreeState` (3: branch + head + status) and `gitTreeState` (`chain.ts`, 2: head + status): one `status --porcelain=v2 -z --branch` (`# branch.head` / `# branch.oid` + entries). Needs a v2 parser mapped back to today's shapes — detached `HEAD` vs v2 `(detached)`, unborn head, rename pairs, untracked `normal` vs `all`. Equality/dirty semantics survive; representation changes make this the riskiest batch — prove with the steer/chain battery. Unmeasured upside on the 102 + 56 + 48 read mass in scenario B.
- `setupMarker` + no-lockfile tree (`core/checks/setup.ts`): `rev-parse --git-dir HEAD^{tree}` in one call.
- Identity-probe skip when the caller already passes full `GIT_AUTHOR/COMMITTER_*` env (production `Repo.identity` configs): the probe result is discarded by the env merge, so skipping is a no-op. Zero effect in tests (identity undefined there).
- `worktree prune` (`sweep.ts`): skip when nothing was removed and every listed path still exists on disk — prune would be a no-op.

## 2. Sites that cannot batch without behavior change

- Store `commit()` 5-spawn chain (`store-backend.ts:84-116`): status (worktree state) → add → staged-confirm diff (index state) → `commit --only` → `rev-parse HEAD`. Each step depends on the previous write; dropping the staged-confirm diff changes the concurrent-vanish edge (returns null today); `rev-parse HEAD` reads a SHA that does not exist until the commit lands. Coalescing the 86 commits per scenario A would change record granularity.
- `landingExplains` merge-base + log pair (`containment-checks.ts:165-176`): `log from..to` is non-empty even when `from` is not an ancestor, so the ancestry check is load-bearing and no single plumbing verb answers both.
- `branchHoldsWork` diff + ls-files (`flow-turn.ts:279-288`): committed-past-base vs untracked are different states; a status-based untracked check is equivalent but still a second spawn.
- All writes (`add`, `commit`, `merge`, `cherry-pick --abort/--skip`, `reset`, `clean`, `push`, `clone`, `worktree add/remove`, `update-ref`, `remote`): ordered and state-changing; only same-state multi-arg forms (P1) batch.
- `hasConflictMarkers` status + MERGE_HEAD rev-parse + diff (`merge.ts:39-65`): the diff range needs MERGE_HEAD to exist first (conditional on the rev-parse), and the second status re-reads after the merge-touched set is known.
- Cross-cwd pairs (`integrationHead` in repoRoot + worktree probes; `headOf` checkout + repoRoot): one git invocation has one cwd.

## 3. Measured per-scenario saving

- Scenario A, interleaved A/B (all pass, spawn counts exact every run): proto 35.74 / 33.31 / 34.72 s vs baseline 40.29 / 36.07 / 31.77 s → medians 34.72 vs 36.07 = **-1.35 s loaded (-3.7%)** for -92 spawns. Pair deltas (-4.6 / -2.8 / +3.0) show the load noise; spawn math cross-checks: 92 × ~12-15 ms ≈ 1.1-1.4 s.
- Scenario B: baseline 19.05 / 19.26 vs proto 18.05 / 20.36 → wall unresolvable (±1 s noise swamps the predicted 28 × ~12 ms ≈ 0.3 s); **spawn-calibrated ≈ -0.3 s**.
- Per-spawn calibration on this box: `rev-parse HEAD` 6.6 ms, `status --porcelain -z` 7.8 ms in a tiny repo (100× loop); scenario-effective ≈ 12-15 ms (larger repos, runProcess overhead, heavier verbs).
- `strace -f -e trace=process -c` cross-check timed out at 60 s (756 execve partial, 95.7% in wait4) — the distortion test-profile §6 noted for this file; src git is ≈ 90% of all execve, the rest test-helper `spawnSync` git. (The 548 execve in test-profile §1 predates this HEAD; instrumented src-git alone is 965 here.)

## 4. Projected suite saving

- Scale: 504 kernel launch/dispatch runs (test-profile §1) × ≈ 485 spawns/launch (both measured scenarios agree: 482 and 488) ≈ 244 K suite git spawns.
- Batch cut: ≈ 494 folder/git-repo launches at the scenario-B rate (-5.7%) + ≈ 10 same-repo launches at the scenario-A rate (-9.5%) ≈ **-14 K spawns (-5.8%)**.
- Wall: 14 K × ~12 ms ≈ 170 s loaded-summed × 0.316 (test-profile loaded→idle ratio) ≈ **-50 s idle summed, ~3% of the 1589 s baseline**. Wall-clock impact is smaller (parallel suite). P6 (v2 status batching) is unmeasured upside on top.
- Assumption risk: per-launch rate extrapolated from two scenarios; commit/turn-dense launches save more (B: -5.7%), store-chain-heavy same-repo launches save less outside P1 (A non-P1: -1.2%).
