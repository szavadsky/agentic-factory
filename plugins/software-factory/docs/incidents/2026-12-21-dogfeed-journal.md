# 2026-12-21 prompt-foundation dogfeed journal

Dogfeed findings recorded during the `prompt-foundation` goal
(`.factory/artifacts/prompt-foundation/intent.md` `[[DogfeedFlakeFix]]`).
Each entry names symptom, evidence, class (buggy, misconfigured, flaky),
escape path, and disposition.

## 1. Lockfile mismatch and 900s setup timeout

- **Symptom:** worktree setup hung until the 900s wall and parked the task
  before any work ran: `setup command timed out after 900s: bun install --cwd
  plugins/software-factory --frozen-lockfile --silent`.
- **Evidence:** record `00005-i0-baseline-infra-r1/end.yaml` (`ok: false`,
  `wallMs: 901872`, base `82c06cea5`); `plugins/software-factory/package.json`
  gained `optionalDependencies` in commit `0a8601354` without regenerating
  `bun.lock`; main fixed the lockfile in commit `0d2e72528`. Re-verified on the
  followed tip in record `00046-i1-gates-green-implement-r1`:
  `bun install --cwd plugins/software-factory --frozen-lockfile` exits 0;
  `gates.sh plugins/software-factory all` exited 0 on the same record
  (wall 1620s).
- **Class:** misconfigured (manifest and lockfile out of sync).
- **Escape path:** a broken frozen install fails worktree setup and parks the
  task (`src/kernel/worktree/task.ts`, `src/kernel/flow-worktree.ts`); the
  `promote` barrier stops the launch, and the relaunch's `followBase` brings
  the fixed base in. 900s is the worktree setup wall in
  `src/core/checks/setup.ts`, not a per-gate timeout.
- **Disposition:** fixed by main `0d2e72528`, carried onto the goal branch by
  `base-follow`, verified by `gates-green`.

## 2. Gate env dirs and `/tmp` leftovers

- **Symptom:** gate declarations export relative directories (all gates in
  `.factory/repo.yaml` declare `TMPDIR: .cache/gate`).
  `planGateEnv` / `createGateEnvDirs` in `src/kernel/gate-command.ts:78-110`
  create them recursively in each worktree, and nothing removes them, so
  `.cache/gate` outlives every gate run (it is gitignored by `.gitignore:46`,
  so it stays as disk litter until `factory clean` or worktree removal).
  Separately, `/tmp/factory-tests-*` scratch dirs from killed/interrupted
  runner runs linger; `gates.ts` evicts them only on a later run against the
  same temp root, after 360 minutes and with a proven-dead owner stamp.
  Configured gates set `TMPDIR: .cache/gate`, so their sweep targets
  `.cache/gate`, not `/tmp`.
- **Evidence:** `src/kernel/gate-command.ts:78-110,260-261` has no removal
  path; `.factory/repo.yaml:51-52,63-64,95-96,103-104` declares the relative
  dirs. The other two sites named by the intent are already clean:
  `src/core/checks/junit-findings.ts:18-40` and
  `src/kernel/dev-cicd-flaky.ts:425-475` both call `fs.rmSync(...)` in
  `finally` (present at goal base `82c06cea5` and at the followed tip), and
  `scripts/gates.ts:378-421` removes its export tmp dir in `finally`. No
  `/tmp` leak was reproduced from those sites. By contrast,
  `run-tests.ts:110-112,264,458,461` creates `factory-tests-*` under
  `scratchRoot()` as plain stamped temp dirs and removes them only on normal
  cleanup, so killed/interrupted runs leave them behind: record
  `00046-i1-gates-green-implement-r1` observed leftover
  `/tmp/factory-tests-A6fnuE` created 22:34 with dead stamp pid 1993228, plus
  three older `factory-tests-*` dirs from earlier runs. The actual recovery
  is the 360-minute stamp-proven eviction in `scripts/gates.ts:47,98-137,377-382`:
  a later `gates.sh` invocation against the same temp root removes stale dirs
  older than `STALE_TMP_MINUTES = 360` whose `scratchVerdict` proves the
  stamped owner is gone. Remaining gap: configured gates set
  `TMPDIR: .cache/gate` (`.factory/repo.yaml:52,64,96,104`), which
  `planGateEnv` exports as the absolute worktree path
  (`src/kernel/gate-command.ts:78-110`), so `gates.ts` resolves its temp root
  to the worktree's `.cache/gate` and sweeps that instead of `/tmp`;
  `run-tests.ts` (a child of `gates.ts`) resolves `scratchRoot()` to the
  native temp root (`/tmp` on POSIX) because that directory is inside a git
  checkout (`scripts/run-tests-scratch.ts:24-37`;
  `src/core/os/shared.ts:110-113`), so its `/tmp` leftovers are only swept by a
  `gates.sh` invocation whose temp root is `/tmp`. The worktree
  sweep (`src/kernel/worktree/sweep.ts:374,433-463`) enumerates registered
  git worktrees and does not touch `/tmp`.
- **Class:** buggy (gate env dirs never removed; `/tmp/factory-tests-*`
  runner-scratch leftovers from killed/interrupted runs also linger); no
  defect at the two `/tmp` sites named by the intent.
- **Escape path:** `gate-scratch-reclaim` removes only dirs the run itself
  created that exactly one gate declares, after every gate of the run exited;
  pre-existing dirs, absolute or escaping dirs, and dirs shared by two gates
  stay; an unresolved path is reported once to infra.
- **Disposition:** gate env dir leak parked to `gate-scratch-reclaim`
  (dogfeed, after foundation-gates); the two `/tmp` sites named by the intent
  closed as already fixed in `finally`. `/tmp/factory-tests-*` leftovers
  recover only through a later `gates.sh` run against the same temp root
  (`/tmp`) with a proven-dead stamp after 360 minutes; the gap that configured
  gates sweep `.cache/gate` instead of `/tmp` is parked with reason to the
  dogfeed milestone, not `reclaim-sweep-points` (the worktree sweep does not
  cover `/tmp`).

## 3. Reclaim sweep points

- **Symptom:** the idempotent sweep `sweepWorktrees` runs only at integration
  checkout (`src/kernel/worktree/checkout.ts:414`), launch end
  (`src/kernel/launch-goal.ts:289`), and `factory clean`
  (`src/kernel/clean.ts:110`). Per-task `reclaimTaskTree` runs on merge
  (`src/kernel/integrate/merge-task.ts`), spike finish
  (`src/kernel/flow.ts:149`), and cancel (`src/kernel/pm/reconcile.ts:452`,
  `src/kernel/pm/validation.ts:494`); the sweep-level cleanup (merge scratch,
  inactive baseline/tester scratch, backend task trees, failed-removal
  retries) waits for the next launch start/end or clean instead of being
  swept at task merge or cancel, spike finish, every launch, and goal end.
- **Evidence:** sweep call sites above; `src/kernel/worktree/sweep.ts:433-463`
  documents what the sweep removes; intent.md `[[DogfeedFlakeFix]]` recorded
  the three original points (`checkout.ts:340`, `launch-goal.ts:267`,
  `clean.ts:99` before `0d2e72528` shifted the lines).
- **Class:** buggy (sweep call sites incomplete).
- **Escape path:** `sweepSingleRepo` deriving status from records
  (`src/kernel/worktree/sweep.ts:363-397,465-478`, TERMINAL set at
  `src/kernel/worktree/sweep.ts:28-32`); only
  merged/finished/cancelled tasks are removed, parked and unmerged tasks keep
  their trees, branches are never deleted, removals that fail are reported
  once and retried, and unresolved cleanup goes to infra
  (`src/kernel/worktree/reclaim.ts:157-168`; plan.md `Reclaim sweep` guard).
- **Disposition:** parked to `reclaim-sweep-points` (dogfeed, after
  foundation-gates).

## 4. Codereview on an empty landing

- **Symptom:** a codereview turn ran with nothing landed to review: the goal
  branch was still at its creation commit `82c06cea5`, `git diff main...HEAD`
  was empty, and no plan or tasks existed. The turn was wasted.
- **Evidence:** record `00008-i1-codereview-r1/end.yaml` outcome: "No merged
  work to review. The goal branch still points to its creation commit,
  82c06cea5, and git diff main...HEAD is empty"; its architect-calibrated
  concern asks to skip merged-code review when no goal changes landed since
  the review baseline.
- **Class:** buggy (missing skip rule in codereview scheduling).
- **Escape path:** an operator steer is the recorded way to require a review;
  an unresolvable review baseline runs the review (plan.md `Codereview skip
  rule`).
- **Disposition:** parked to `codereview-skip-empty` (dogfeed, after
  foundation-gates).

## 5. Outcome-repair waste (44% of turns in builds i1–i5)

- **Symptom:** outcome-file repair wasted 44% of turns in builds i1–i5 before
  this foundation (pre-foundation pin): agents finished work but their outcome
  failed schema or step acceptance, spending repair turns.
- **Evidence:** intent.md `[[DogfeedFlakeFix]]` pre-foundation pin (builds
  i1–i5); plan.md `outcome-repair-causes` fact-finder (failure classes:
  YAML syntax, missing/unknown field, enum misuse, wrong path, step-semantic
  rejection) and the `schema-source` milestone that follows.
- **Class:** misconfigured (outcome contract/schema mismatch; per-class
  breakdown pending the `outcome-repair-causes` spike).
- **Escape path:** `factory validate` parity with kernel acceptance and
  generated invocation schemas from one schema source (`schema-source`
  milestone); repair turns are bounded by `repairTurns`/flow reminders
  (`src/kernel/agent/turn.ts:183`).
- **Disposition:** parked to `outcome-repair-causes` (fact-finder) and
  `schema-source`; the waste-share yardstick is `[[WastedTurnTracking]]`.

## 6. Flaky timing tests under full-suite load

- **Symptom:** the full test sweep (`bun scripts/run-tests.ts`) went red on 5
  tests in 3 files under gate load: 5487 pass, 38 skip, 5 fail across 824
  files (1578.32s). All 5 pass when re-run focused.
- **Evidence:** record `00046-i1-gates-green-implement-r1` gate log:
  - `test/core/proc-windows-abort-fake-table.test.ts` "the 500 ms late SIGKILL
    never targets a pid whose leader exit was observed": `cleanupUnresolved`
    set because the child had not exited within the 100 ms stream grace
    (`STREAM_GRACE_MS`, `src/core/proc.ts:26`) under load.
  - `test/kernel/probe-kernel-wall.test.ts` "an omp Silent wait survives past
    abortMs and completes" and "an omp Silent wait past the cap ends at the cap
    naming probe and cap": the 600 ms initial abort wall fired before the fake
    omp emitted its probe, because `SPAWN_ALLOWANCE_MS` is 0 on non-Windows
    (`test/helpers/host-latency.ts:11-17`).
  - `test/kernel/store-push-bounded.test.ts` "bounds a hanging git push and
    leaves the store usable" and "retries a failed push on the next store
    write even when there is no new diff": the post-recovery push exceeded the
    test's 0.3 s `pushTimeoutSec` budget under load.
  The runner then logged `tests gate: run red; re-running 3 failed file(s)
  once` and the focused retry passed 19/19 tests in 11.01s; the tests gate
  finished green with wall 1589.6s.
- **Class:** flaky (fixed sub-second timing budgets under full-suite load).
- **Escape path:** `scripts/run-tests.ts` re-runs failed files once and merges
  the passing retry report (19/19 green here); repeated failures on retry stay
  red, and `config/test-quarantine.json` plus `flaky` gate adjudication cover
  repeat offenders.
- **Disposition:** parked with reason to the dogfeed milestone (`flaky`
  baselines): self-healed by the built-in focused retry in this run; test
  budget fixes (`STREAM_GRACE_MS`, spawn allowance, push test timeout) are
  dogfeed work, not this verification task.

## 7. Fast-suite flake: emergency-repair case under load

- **Symptom:** the fast-suite tests gate on this task's tree went red on one
  case in `test/kernel/cicd-unblock-all-kinds.test.ts` during the sweep
  (3530 pass, 28 skip, 1 fail across 467 files, 322.05s), then passed in the
  runner's focused retry (6 pass, 0 fail, 48 expect() calls, 17.56s).
- **Evidence:** record `00051-i1-gates-green-checks-r1/end.yaml:51-84` on
  this task's tree: the sweep failed on
  `test/kernel/cicd-unblock-all-kinds.test.ts > a slow red that cannot close
  opens one emergency repair with no skips, and multiple confirmed files
  reuse it`; the retry ran 6 tests across 1 file in 17.56s, `end.yaml:81-84`
  records that case under `flaky`, and the tests gate finished green with
  wall 339.9s (load 3.46 → 10.41; cold run, 0/1 cached).
- **Class:** flaky (failed in the loaded sweep, passed on the focused retry;
  host load rose from 3.46 to 10.41 during the run).
- **Escape path:** `scripts/run-tests.ts` re-runs failed files once and merges
  the passing retry report; repeated failures on retry stay red, and
  `config/test-quarantine.json` plus `flaky` gate adjudication cover repeat
  offenders.
- **Disposition:** parked with reason to the dogfeed milestone (`flaky`
  baselines): the final tests gate was green in record `00051`; this case is
  distinct from the full-suite timing flakes in entry 6.
