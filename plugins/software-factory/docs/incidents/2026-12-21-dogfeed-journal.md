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
- **Escape path:** removing the task worktree removes its gate scratch with it.
- **Disposition:** parked: scratch goes with its worktree. The
  `gate-scratch-reclaim` task and its two follow-ups are cancelled: after four
  rounds it was 2,120 added lines with a false red from early deletion, against
  4K to 180K of scratch per worktree. The two `/tmp` sites named by the intent
  closed as already fixed in `finally`. `/tmp/factory-tests-*` leftovers
  recover only through a later `gates.sh` run against the same temp root
  (`/tmp`) with a proven-dead stamp after 360 minutes; that gap stays parked
  to the dogfeed milestone, not `reclaim-sweep-points` (the worktree sweep
  does not cover `/tmp`).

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
- **Disposition:** fixed by `codereview-skip-empty`: a non-steer consult
  with no task landing since the last successful codereview (goal start
  when none) records a `codereview-skip` step instead of running the review;
  a steer-triggered consult, a landing even when later reverted, and an
  unresolvable baseline still run it.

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

## 6. Full-suite flake: late SIGKILL vs observed leader exit under load

- **Symptom:** `test/core/proc-windows-abort-fake-table.test.ts` "the 500 ms
  late SIGKILL never targets a pid whose leader exit was observed" failed in
  the full-suite sweep under load: the result carried `cleanupUnresolved`
  "termination after abort unverified for pid ...: child had not exited when
  the run returned" even though the forwarded SIGTERM killed the child. It
  passed on the focused retry.
- **Evidence:** record `00046-i1-gates-green-implement-r1` gate log (the full
  sweep had 5 failures across 3 files; this case failed at
  `test/core/proc-windows-abort-fake-table.test.ts:120`; the focused retry
  passed 19/19 in 11.01s; tests gate wall 1589.6s). `scheduleGraceFinish` called
  `finish()` directly from the grace timer (`src/core/proc.ts`), so under load a
  child exit pending in the poll phase of the same loop turn lost to the timer
  phase and returned unverified evidence; reproduced with 24 concurrent copies
  (1 red with the same message).
- **Class:** flaky (timer-phase grace finish raced a pending child exit under
  load).
- **Escape path:** an abort/timeout whose leader exit is unobserved at return
  keeps the child-group claim and reports `cleanupUnresolved` as infra
  evidence instead of silent success; `scripts/run-tests.ts` re-runs failed
  files once, repeated failures stay red, and `config/test-quarantine.json`
  plus `flaky` gate adjudication cover repeat offenders.
- **Disposition:** fixed by `flaky-gate-repair`: `scheduleGraceFinish` destroys
  stdio then defers `finish()` to the check phase (`setImmediate`), and the
  grace is 300ms (was 100ms), so a poll-phase or delayed signalled leader
  exit is observed under load while staying inside the 500ms
  late-SIGKILL/retained-claim contract. `finish()` marks `settled = true`
  and `cleanup()` cancels the queued `graceImmediate` handle so terminal
  cleanup runs once if `close` and the deferred grace callback overlap.
  Re-verified under load: 6/6 concurrent copies of the
  late-SIGKILL/observed-exit cases and 4/4 full proc-file copies passed.

## 7. Full-suite flake: omp Silent wait cancelled before the probe

- **Symptom:** `test/kernel/probe-kernel-wall.test.ts` "an omp Silent wait
  survives past abortMs and completes" failed in the full-suite sweep: the
  stop was `{kind: "infra", cause: "timeout", details: "abort timeout 600ms
  exceeded (orphan unsettled after 50ms grace; session dropped)"}` instead of
  `{kind: "done"}`.
- **Evidence:** record `00046-i1-gates-green-implement-r1` gate log (the full
  sweep had 5 failures across 3 files; this case failed at
  `test/kernel/probe-kernel-wall.test.ts:167`; the focused retry passed 19/19
  in 11.01s). `test/helpers/host-latency.ts:11-17` gave `SPAWN_ALLOWANCE_MS`
  only on Windows (0 on POSIX), so the 600ms abort wall that starts at turn
  start fired before the loaded fake omp emitted its probe; reproduced 24/24
  with 24 concurrent copies.
- **Class:** flaky (Windows-only spawn allowance; loaded POSIX spawn
  overran the sub-second abort wall).
- **Escape path:** a wall that fires before the probe ends the turn with
  named infra evidence (`abort timeout ...; orphan unsettled ...; session
  dropped`), never a silent success; `scripts/run-tests.ts` re-runs failed
  files once, repeated failures stay red, and `config/test-quarantine.json`
  plus `flaky` gate adjudication cover repeat offenders.
- **Disposition:** fixed by `flaky-gate-repair`: `SPAWN_ALLOWANCE_MS`
  defaults to 4000ms on non-Windows too (Windows 20s and the
  `FACTORY_TEST_SPAWN_ALLOWANCE_MS` override unchanged), giving the abort
  wall 4600ms; 4/4 concurrent loaded copies passed.

## 8. Full-suite flake: omp Silent wait past the cap ends unprobed

- **Symptom:** `test/kernel/probe-kernel-wall.test.ts` "an omp Silent wait
  past the cap ends at the cap naming probe and cap" failed in the same
  full-suite sweep with the same early `abort timeout 600ms exceeded
  (orphan unsettled after 50ms grace; session dropped)` stop instead of the
  capped wall naming `probe: reply Silent 60min` and `wall capped at 1200ms`.
- **Evidence:** record `00046-i1-gates-green-implement-r1` gate log (case at
  `test/kernel/probe-kernel-wall.test.ts:205`); same 0-on-POSIX
  `SPAWN_ALLOWANCE_MS` as entry 7, so the probe never arrived to extend the
  wall to its 2x cap; reproduced 24/24 under 24 concurrent copies.
- **Class:** flaky (same Windows-only spawn allowance).
- **Escape path:** same as entry 7: the wall names the abort tier and orphan
  evidence, and `scripts/run-tests.ts` retry plus
  `config/test-quarantine.json`/`flaky` gate adjudication catch repeat
  offenders.
- **Disposition:** fixed by `flaky-gate-repair` with the 4000ms non-Windows
  spawn allowance; the wall now reaches the 2x cap (9200ms) and the stop
  names the probe reply and cap. 4/4 concurrent loaded copies passed.

## 9. Full-suite flake: hanging git push leaves the store usable

- **Symptom:** `test/kernel/store-push-bounded.test.ts` "bounds a hanging git
  push and leaves the store usable" failed in the full-suite sweep: after
  disabling the hanging remote, `store.writeFile("recovered.txt", "ok\n")`
  rejected with `GitError: git push origin HEAD failed with exit code 1: git
  push timed out after 0.3s`.
- **Evidence:** record `00046-i1-gates-green-implement-r1` gate log (case at
  `test/kernel/store-push-bounded.test.ts:117`); the test configured
  `pushTimeoutSec: 0.3`, smaller than a loaded local push; reproduced 16/16
  with 16 concurrent copies of the file.
- **Class:** flaky (0.3s push budget under load).
- **Escape path:** a push that outlives its wall fails loudly with the
  timeout while the local commit survives and the store retries on the next
  write; `scripts/run-tests.ts` retry plus
  `config/test-quarantine.json`/`flaky` gate adjudication cover repeat
  offenders.
- **Disposition:** fixed by `flaky-gate-repair`: the file's push-timeout
  budget is `PUSH_TIMEOUT_SEC = 5` and the wait/elapsed assertions scale with
  it; 16/16 loaded copies passed.

## 10. Full-suite flake: failed-push retry with no new diff

- **Symptom:** `test/kernel/store-push-bounded.test.ts` "retries a failed
  push on the next store write even when there is no new diff" failed in the
  full-suite sweep: after disabling the hanging remote, rewriting the same
  content rejected with `git push timed out after 0.3s` instead of landing
  the unpushed commit on origin.
- **Evidence:** record `00046-i1-gates-green-implement-r1` gate log (case at
  `test/kernel/store-push-bounded.test.ts:196`); same 0.3s push budget as
  entry 9; reproduced 16/16 with 16 concurrent copies.
- **Class:** flaky (0.3s push budget under load).
- **Escape path:** the next write retries pending commits; an expired push
  bound fails loudly and leaves the retry pending; `scripts/run-tests.ts`
  retry plus `config/test-quarantine.json`/`flaky` gate adjudication cover
  repeat offenders.
- **Disposition:** fixed by `flaky-gate-repair` with the same 5s push
  budget; the sibling `keeps the push timeout outside the checkout queue`
  (0.5s) and `retries a failed push at launch` (0.3s) budgets were raised
  with it and the launch case's test timeout to 120s. 16/16 loaded copies
  passed.

## 11. Fast-suite flake: slow-red emergency-repair confirmation

- **Symptom:** the fast-suite tests gate went red on one case in
  `test/kernel/cicd-unblock-all-kinds.test.ts` during the sweep (3530 pass,
  28 skip, 1 fail across 467 files, 322.05s): "a slow red that cannot close
  opens one emergency repair with no skips, and multiple confirmed files
  reuse it"; it passed in the runner's focused retry (6 pass, 0 fail, 48
  expect() calls, 17.56s).
- **Evidence:** record `00051-i1-gates-green-checks-r1/end.yaml:51-84` on
  this tree (the case is in the `flaky` list at lines 81-84; tests gate wall
  339.9s, green; load 3.46 → 10.41). The test declared
  `gates: [{ id: "tests", command: "true", timeoutSec: 0.4 }]`; the declared
  tests gate timeout is also the shared confirmation deadline
  (`src/kernel/dev-cicd-deadline.ts`), so a loaded focused-runner spawn
  expired the 0.4s deadline and turned a confirmation into an advisory
  `cannot close` (`src/kernel/dev-cicd-flaky.ts` `couldNotStart` →
  `finishAdvisory`); reproduced with 24 concurrent copies (1 failed
  `expect(twoRed.outcome).toBe("temporary workaround")` at line 376,
  received "cannot close").
- **Class:** flaky (0.4s gate timeout/confirmation deadline under load).
- **Escape path:** an expired confirmation deadline records an advisory
  `cannot close` (`couldNotStart`, non-blocking, no repair opened) instead
  of deadlocking the launch; `scripts/run-tests.ts` re-runs failed files
  once, repeated failures stay red, and `config/test-quarantine.json` plus
  `flaky` gate adjudication cover repeat offenders.
- **Disposition:** fixed by `flaky-gate-repair`: the test's tests gate
  timeout is 30s (the confirmation deadline), keeping the red re-run within
  the suite bound so it still routes to one emergency repair. 24/24 loaded
  copies passed.

## 12. Store-conflict case hits its 60s per-test bound

- **Symptom:** `test/kernel/store-backends-store-conflict.test.ts` "starts
  two consecutive launches when a store commit conflicts and keeps it for
  repair" hit its 60s bound in the state-steering sweep, the runner retry and
  an isolated rerun at load 21-45.
- **Evidence:** reproduced in isolation at load 6-14 (four of five runs
  of the unchanged case red at 60.0-60.7s). No hang: each of the three
  launches progressed, about 20s apiece. A `GIT_TRACE2_EVENT` run counted 896
  git processes taking 36s of a 68s file wall, 98 of them signed store
  commits: fixture repos inherited the host `commit.gpgsign=true`. Turning
  signing off alone did not turn the case green (60.0s at load 11).
- **Class:** misconfigured (a 60s bound on a case running three full
  launches; fixture repos inheriting host commit signing).
- **Escape path:** a real hang still ends at the case's 300s bound and
  reddens the file; `scripts/run-tests.ts` re-runs failed files once, and
  `config/test-quarantine.json` plus `flaky` gate adjudication cover repeat
  offenders.
- **Disposition:** fixed by `store-conflict-timeout-repair`: the case bound is
  300s and `test/helpers/tmp-repo.ts` pins `commit.gpgsign=false`. Six
  concurrent copies passed 6/6 at load 21-40 (220-236s file wall each); with
  a 180s bound, 3 of 6 failed at load 19-29. The sibling two-launch case in
  `store-backends-operator-edit.test.ts`, which hit the same 60s bound in
  the state-steering sweep at load 28-45, got the same bound.

## 13. Shared sweep/retry deadline starving retry under load

- **Symptom:** `scripts/run-tests.ts` previously applied one shared wall
  deadline (`suiteDeadlineAt`, 600s default for `--suite` runs or the
  remaining gate deadline exported as `FACTORY_SUITE_TIMEOUT_SEC`) to both
  the initial sweep and `rerunRed`. A long sweep under concurrent gate load
  could leave too little time for the single focused retry to distinguish a
  transient flake from a persistent failure, killing retry with the shared
  `tests gate: suite deadline ...s exceeded` message.
- **Evidence:** attached concerns `c-74c9360580` (load 24.15 → 31.62 with
  two gates running), `c-fd42016d43`, `c-30a28d2d62`, `c-b1217fa168`,
  `c-1e86700568`, and `c-631bc3c77d` (note: `fast` is now 31 files after
  rebalance, `MAX_TEST_WORKERS` is capped at 6 by `gate-load-budget`, and
  `src/kernel/gates-deadline.ts` now exports `FACTORY_GATE_DEADLINE_AT_MS`
  on Linux as well as Windows, so production gates run under a 900s Linux /
  1800s Windows external timeout). Verified on the repaired runner with
  `bun test --timeout=60000 test/scripts/run-tests.test.ts test/scripts/run-tests-retry-headroom.test.ts`
  (30 pass, 0 fail) and a 9-way concurrent loaded stress run (load average
  16.47 → 17.70, 15m 20.81): 3/3 late flakes (9.5–9.6s sweep inside 12s sweep
  budget + 3.0s retry exceeding leftover ~2.4–2.5s sweep time) recovered green
  within the 4s reserved headroom (gate walls 13.1–13.6s); 3/3 hanging retries
  inside an 8s timeout (6s sweep + 2s retry) exited 1 at 2.6–2.8s reporting
  `tests gate: retry deadline 2s exceeded (suite timeout 8s; ...)`; 3/3
  persistent reds exited 1 on the merits (0.4–0.5s) with no deadline error.
- **Class:** buggy (runner shared one wall deadline across sweep and retry,
  so sweep consumption starved retry and misattributed retry timeouts to the
  sweep).
- **Escape path:** `scripts/run-tests-budget.ts` reserves bounded retry
  headroom (`DEFAULT_RETRY_HEADROOM_SEC = 120`, capped at
  `MAX_RETRY_SHARE = 0.25` for smaller external timeouts). Default
  `--suite` runs without `FACTORY_SUITE_TIMEOUT_SEC` keep their 600s green
  sweep bound unchanged and add 120s retry headroom (720s total, inside the
  900s gate timeout). Externally imposed timeouts reserve headroom inside the
  caller timeout so total wall never exceeds it, and retry exhaustion reports
  `tests gate: retry deadline ...s exceeded` separately from sweep timeouts.
  The single-retry rule is unchanged.
- **Disposition:** fixed by `gate-retry-headroom`. Residual trade-off noted:
  under an externally imposed hard timeout (such as the 900s Linux gate
  deadline exported via `FACTORY_GATE_DEADLINE_AT_MS`), reserving 120s for
  retry reduces the sweep bound to 780s (still above the old 600s default),
  because an unbounded green sweep cannot be distinguished from a red sweep
  until it finishes. Unrelated per-test timeouts cited in `c-1e86700568`
  (beyond `store-push-bounded.test.ts` and the two store-backend cases fixed
  by `store-conflict-timeout-repair` in entry 12) and `c-631bc3c77d` (beyond
  the three files widened by `cicd-repair-7`) remain outside this runner fix.

## 14. Agent-flow flake: timed-out turn accepted its orphan's late outcome

- **Symptom:** `test/kernel/turn-end-commit.test.ts` "a timed-out turn commits
  once its orphan is reaped; the retry sees its files" failed under load on
  `expect(seen.retrySaw).toBe("timeout-work\n")` with `undefined`: no retry
  ran.
- **Evidence:** record `00626-i3-agent-flow-slow-verify-implement-r1` concern
  1 (3 failures, 1 pass); reproduced focused before the fix (3 of 3 runs, case
  18.5-25.3s, load 16-30). The timed-out record carried the infra timeout stop
  and the orphan's outcome, and the next dispatch ran `checks` and `qa`. The
  fake harness ends a turn on abort, so nothing waited for the script: its
  1200ms sleep before writing the outcome only raced the kernel's outcome read
  after the 600ms abort.
- **Class:** flaky (a wall-clock sleep raced the kernel). The kernel is right:
  a delivered outcome counts despite a timeout
  (`src/kernel/derive-task-turn.ts`).
- **Escape path:** `scripts/run-tests.ts` re-runs failed files once; repeated
  failures stay red, and `config/test-quarantine.json` plus `flaky` gate
  adjudication cover repeat offenders.
- **Disposition:** fixed by `turn-end-commit-load-repair`, not quarantined.
  The first implement turn now outlives its abort, writes its file late and
  delivers no outcome, so the commit has to wait for the orphan (with
  `TIMEOUT_SETTLE_GRACE_MS` set to 0 the case fails on the missing file).
  Loaded runs on a 20-core host, all passing: 3 sequential focused runs (wall
  30s, 27s, 47s; load 21-30), then 16 concurrent copies with the host test
  slot bypassed (wall 98-112s; load 25 → 59).

## 15. Remaining full-tests-gate timeout cases on `0a1eeb0a9`

- **Symptom:** after `store-conflict-timeout-repair` (`71e99d7bb`, entry 12)
  and `turn-end-commit-load-repair` (`f1e738666`, entry 14), the other cases
  flagged by records `00676` and `00696` on `0a1eeb0a9` were tight wall-clock
  timeouts under multi-worktree load (20 logical CPUs, load 17–35). On
  `f1e738666` (with `tmp-repo.ts` pinning `commit.gpgsign=false`), every one of
  the 8 suites partitioning the tree (839 non-quarantined files, plus 1
  linux-quarantined file skipped in the explicit `state-steering` half-run =
  840 files, 5,599 tests) passed with zero unresolved failures; two cases still
  failed the `state-steering` half-2 sweep and recovered on retry:
  - `test/kernel/status-write-cheap.test.ts` "bounds a write over 1,000
    records, folds later records, and never awaits offline prices": sweep failed
    at `20087.95ms` vs its 20s test timeout (covering 1,000-record fixture
    creation plus `writeStatus`), passed retry in `12.90s`.
  - `test/kernel/quota-persist.test.ts` "skips the pool on a relaunch before
    its stored reset, then uses it again": sweep failed at `60248.23ms` vs its
    60s cap (two full launches), passed retry in `29.46s`.
  Four more previously red cases ran close to their caps or internal waits:
  - `test/kernel/record-index.test.ts` (5,000 records / 15,000 files): passed
    `state-steering` half 2 at `60.22s` file wall vs its 60s test timeout.
  - `test/kernel/scenario3.test.ts` (5 full launches per test, 2 tests): passed
    `plan-scenarios` half 2 at `55.6s` file wall (~42s/test sequentially at
    load 13–15) vs its 60s test timeout.
  - `test/kernel/store-backends-landing.test.ts` "lands the first launch's
    writes on the goal branch before the relaunch" (2 full launches): passed
    `merge-landing` at `48.98s` vs its 60s test timeout.
  - `test/kernel/boundary-serialize.test.ts` "lets a steer-PM turn run beside a
    held merge gate": passed `state-steering` half 1 at `28.2s`, but failed
    in `00676`/`00696` on its internal `waitFor(holding, 15_000)` against a
    30s gate hold and 10s steer deadline.
- **Evidence:** direct run of the 12 `00696`/`00676` files passed 42/42
  (`214.93s`, load 14.8→11.0). Suite runs on `f1e738666`: `merge-landing`
  687 pass / 10 skip / 0 fail (`234.0s`, load ~21; `store-backends-merge`
  `22.1s`); `state-steering` half 1 539/0 (`257.1s`, load ~23);
  `state-steering` half 2 485 tests, 2 sweep flakes above passing retry
  (`402.3s`, load ~28; `store-backends-store-conflict` `32.1s`,
  `store-backends-operator-edit` `51.0s`); `plan-scenarios` half 1 517/0
  (`223.8s`, load ~31); `plan-scenarios` half 2 467/0 (`169.2s`, load ~27;
  `scenario7` `24.2s`); `runtime-harness` 812 pass / 28 skip / 0 fail
  (`90.3s`, load ~28); `cli-tooling` 617/0 (`123.0s`, load ~28);
  `kernel-contracts` 369/0 (`18.6s`, load ~23); `fast` 129/0 (`58.0s`,
  load ~27). On the merged tree (`b16ccd822` + `bbdba1fdd`) the six files with
  widened budgets (`quota-persist`, `status-write-cheap`, `boundary-serialize`,
  `record-index`, `scenario3`, `store-backends-landing`) passed 22/22 in each
  of 3 sequential isolated runs (48–55s, load 5–9) and in each of 4 concurrent
  copies (77s, load up to 20).
- **Class:** misconfigured (tight 20s/60s test caps and 10–30s internal waits
  on multi-launch or large-fixture tests; prior runs also inherited host
  `commit.gpgsign=true` until `71e99d7bb`). `status-write-cheap` and
  `store-backends-merge` also manifested as flaky under multi-worktree load.
- **Escape path:** each raised bound still terminates a real hang and reddens
  the file (`status-write-cheap` keeps its offline-price hang guard at 120s);
  `scripts/run-tests.ts` re-runs failed files once, and
  `config/test-quarantine.json` plus `flaky` gate adjudication cover repeat
  offenders.
- **Disposition:** fixed in `full-tests-gate-failures-repair`, not quarantined:
  raised `quota-persist` test timeout 60s → 180s; widened
  `status-write-cheap` (hang guard 120s, timeout 180s), `boundary-serialize`
  (gate hold 300s, `waitFor` 120s, steer deadline 120s, timeout 300s),
  `record-index` (180s bound for both the test timeout and the `afterEach`
  hook; QA round 1 found the hook still on the default bound),
  `scenario3` (180s), and `store-backends-landing`
  (180s) — merged with `cicd-repair-8` (`3e49c2449`, in `bbdba1fdd8`) keeping
  the wider budgets. `store-backends-store-conflict`
  and `store-backends-operator-edit` closed by `store-conflict-timeout-repair`
  (entry 12); `turn-end-commit` closed by `turn-end-commit-load-repair`
  (entry 14); `store-backends-merge`, `epic-drain-lift`,
  `primary-failure-latch`, `primary-failure-latch-resume`, `scenario7`,
  `steer-holds`, and `launch-crash-bound` passed first-sweep with zero
  retries on `f1e738666`.

## 16. `agent-flow` deadline worker-crashes (`c-fcacdfc273`) and the full gate wall

- **Symptom:** `c-fcacdfc273` reported `agent-flow` red with 12 failures and
  6 crashed workers (62 of 155 files reported, load 38–55). Separately,
  `plugins/software-factory/scripts/gates.sh plugins/software-factory tests`
  had not completed on `0a1eeb0a9` within 3600s under multi-worktree load.
- **Evidence:** on `f1e738666`, `agent-flow` (161 files) with
  `FACTORY_SUITE_TIMEOUT_SEC=540` completed 142 files with 834 passing tests,
  0 real failures, and 6 `(worker crashed)` entries, the 6 in-flight parallel
  workers killed when the 540s deadline fired (load 17→35); the 19 unfinished
  files passed 105/105 (`163.5s`, load 22). On the merged tree (`b16ccd822` +
  `bbdba1fdd`) the full `gates.sh tests` run exited 0: 5582 pass, 38 skip,
  0 fail across 841 files, 4 files quarantined on linux, wall `1721s`, load
  22 at start and 16 at end, no retry. `agent-flow` under its default 600s
  deadline passed 931/931 across 161 files in `286.9s` (load 15→12).
- **Class:** flaky (load-dependent: the same `agent-flow` files take under
  300s at load 12–15 and overrun 540s at load 17–35).
- **Escape path:** `scripts/run-tests.ts` reports `suite deadline ... exceeded`
  with slowest and unfinished files, reaps its seam workers, and never marks a
  short file set green.
- **Disposition:** no product or test bug found in the `c-fcacdfc273` files;
  full gate green on the merged tree. `agent-flow` was not re-measured at the
  reported load 38–55; its 600s default deadline is unchanged.

## 17. `state-steering` gate budget below loaded suite wall

- **Symptom:** the `state-steering` slow suite hit both a 600s and a 900s
  deadline on a busy host even when the named case passed (`c-8cc4f74f9d`).
- **Evidence:** `c-8cc4f74f9d` recorded `state-steering` green in 695.7s at
  load 5-9, timing out at 600s and 900s at load 33-35, and green in 1405s with
  `FACTORY_SUITE_TIMEOUT_SEC=3600`. `config/test-suites.json` puts 184 files in
  `state-steering` (largest suite, including multi-launch store-backend tests).
  After `gate-retry-headroom` (`33a20b448`), a 900s gate timeout reserves 120s
  for retry and leaves only 780s for the initial sweep.
- **Class:** misconfigured (`.factory/repo.yaml` `state-steering` `timeoutSec:
  900` left 780s sweep headroom for a suite measured at 1405s under load).
- **Escape path:** `scripts/run-tests-budget.ts` still enforces the outer gate
  deadline (`1800s`) with 120s reserved for the single focused retry (1680s
  sweep budget) and reports sweep vs retry deadline exhaustion separately.
  `config/test-quarantine.json` and `flaky` gate adjudication cover repeat
  offenders.
- **Disposition:** fixed by `timing-sensitive-budgets-repair`: raised
  `.factory/repo.yaml` `state-steering` `timeoutSec` from `900` to `1800`
  (matching `windowsTimeoutSec: 1800`) and updated the comment explaining why
  Linux uses 1800s. Splitting the 184-file suite remains outside this budget
  repair.

## 18. Named timing-sensitive test budgets audit and repair

- **Symptom:** debts `00678-i3-gate-retry-headroom-implement-r1#2`,
  `00858-i3-gate-retry-headroom-implement-r1#2`, and
  `00707-i3-store-conflict-timeout-repair-implement-r1#3` tracked
  timing-sensitive test budgets left outside `gate-retry-headroom` and
  `store-conflict-timeout-repair`.
- **Evidence:** measured on a 20-core host at load 16.6-29.4 after the
  sequenced deps landed (`store-conflict-timeout-repair` `71e99d7bb`,
  `turn-end-commit-load-repair` `f1e738666`, `gate-retry-headroom` `33a20b448`,
  and `cicd-repair-8` `3e49c2449`):
  - Already repaired by sequenced deps / prior commits:
    - `test/kernel/store-backends-store-conflict.test.ts` and
      `test/kernel/store-backends-operator-edit.test.ts`: `300_000` bound plus
      `commit.gpgsign=false` in `test/helpers/tmp-repo.ts` (`71e99d7bb`, entry
      12).
    - `test/kernel/turn-end-commit.test.ts`: deterministic orphan-wait fix
      (`f1e738666`, entry 14).
    - `test/kernel/record-index.test.ts` test body only: `180_000`
      (`3e49c2449`); its `beforeEach`/`afterEach` hooks stayed at Bun's
      default timeout (5s standalone, 60s under runner `--timeout`) — fixed in
      `timing-sensitive-budgets-repair` below.
    - `test/kernel/status-write-cheap.test.ts`: hang guard `120_000` and test
      timeout `180_000` (`3e49c2449`); measured 7.63s at load 21.99 (2 pass).
    - `test/kernel/boundary-serialize.test.ts` merge-gate test: `300_000`
      bound, `seq 1 6000`, `120_000` waits/deadline (`3e49c2449`).
    - `test/kernel/store-backends-landing.test.ts` launch test 1: `180_000`
      (`3e49c2449`).
  - Repaired in `timing-sensitive-budgets-repair`:
    - `test/kernel/record-index.test.ts`: added file-scoped
      `setDefaultTimeout(180_000)` (dropping the redundant per-test `180_000`
      argument), matching `validate-run-config.test.ts` and
      `self-improve-saga.test.ts`. The prior `3e49c2449` change only widened
      the `it(...)` body budget, leaving `afterEach`'s synchronous
      `fs.rmSync(goalDir, { recursive: true, force: true })` over ~15,003
      seeded files under Bun's default hook timeout (QA r1 reproduced 2 fails
      in 4 runs at load 17-22: `a beforeEach/afterEach hook timed out for this
      test` with all 20 expects executed). Empirically verified on the then-pinned Bun
      that `setDefaultTimeout` covers both async and synchronous `afterEach`
      hooks with and without `--timeout` (overriding a tighter CLI
      `--timeout`). Verified 5/5 consecutive isolated runs without `--timeout` (17.81s, 9.91s, 10.31s, 8.93s, 6.63s at load 10.87-12.86) and 8/8 concurrent copies (16.61s-17.03s at load 9.57->11.56).
    - `test/kernel/seam-marker-reap.test.ts`: `sleep 10` -> `sleep 300` (three
      sites, matching `seam-reap-non-trapping.test.ts` in `3e49c2449`),
      `timeoutSec: 0.3` -> `2` so `sh` installs its `TERM` trap before timeout
      under load, and per-test timeouts `30_000` -> `180_000` (30s was shorter
      than `waitForPid`'s `30_000 + SPAWN_ALLOWANCE_MS` = 34s POSIX / 50s
      Windows default). Verified 4/4 pass in 4.61s at load 21.50 (baseline
      11.39s at load 29.40; 20/20 concurrent pass before edit at load
      16.56->19.96).
    - `test/kernel/store-backends-landing.test.ts` test 2 (`aborts a mid-batch
      conflict and replays per sha with the same report`): `60_000` ->
      `180_000`. Whole file passed 3/3 in 34.02s at load 20.98 (baseline 97.70s
      at load 18.83).
    - `test/kernel/store-backends-merge.test.ts` test 1 (`merges alpha and
      persists its artifacts through same-repo`): `60_000` -> `180_000`. Whole
      file passed 3/3 in 23.64s at load 19.06 (baseline 22.26s at load 20.54).
    - `test/kernel/steer-held-note.test.ts` (6 multi-launch tests): `60_000` ->
      `180_000`. Whole file passed 6/6 in 60.55s at load 18.70 (baseline 36.76s
      at load 22.28).
    - `test/kernel/epic-drain-lift.test.ts` (8 flow-repo tests): `60_000` ->
      `180_000`. Whole file passed 8/8 in 45.97s at load 19.89 (baseline 62.02s
      at load 18.89).
    - `test/kernel/boundary-serialize.test.ts` (2 remaining single-launch
      containment tests): `60_000` -> `180_000`, matching `3e49c2449`. Whole
      file passed 3/3 in 22.70s at load 21.61 (baseline 18.84s at load 24.47).
  - Verified healthy without code changes (10x-26x per-test headroom, no
    internal wall-clock race):
    - `test/harness/acpx-compact.test.ts`: `setDefaultTimeout(60_000)` with no
      wall-clock assertions (cache test freezes `Date` via fake clock). Passed
      34.16s sequential at load 27.04 and 32.72s/33.76s in 6-way concurrent
      load (load 19.72->20.90; ~4.2s/test avg).
    - `test/cli/bootstrap-dispatch-slot.test.ts`: queued test checks
      state-at-release (`ranBeforeRelease === false`) and timeout test checks
      exit `124` against `AGENTD_HANGS`. Passed 23.66s sequential at load 25.29
      and 11.31s/11.36s in 6-way concurrent load (~2.3s/spawn test avg).
    - `test/harness/crash-details.test.ts`: 9 spawn tests at `60_000` with 30s
      internal abort/ready timeouts. Passed 40.85s sequential at load 23.16 and
      42.31s/51.73s in 6-way concurrent load (~4.5-5.7s/spawn test avg).
    - `test/kernel/steer-held-note-drain.test.ts`: pure filesystem, passed
      2.45s at load 20.54 (3 pass).
- **Class:** misconfigured (per-test bounds of 30s-60s too tight for loaded
  multi-launch, git-heavy, and seam-reap tests; `seam-marker-reap` also had a
  0.3s `TERM`-trap startup margin and 10s sleepers); flaky-under-load risk
  already resolved on the four verified-healthy files after `gpgsign=false`
  (`71e99d7bb`) and `MAX_TEST_WORKERS=6` (`gate-load-budget`).
- **Escape path:** widened timeouts still terminate hangs at `180_000` (or
  `300_000` for multi-launch store-conflict/boundary tests); `finally` blocks
  kill raised `sleep 300` helpers; `scripts/run-tests.ts` retries failed files
  once with reserved headroom (`33a20b448`), and `config/test-quarantine.json`
  plus `flaky` gate adjudication cover repeat offenders.
- **Disposition:** closed across `store-conflict-timeout-repair` (`71e99d7bb`),
  `turn-end-commit-load-repair` (`f1e738666`), `cicd-repair-8` (`3e49c2449`),
  and `timing-sensitive-budgets-repair`. No cases needed quarantine.

## 19. QA r1 settled-tip gate timeout cases

- **Symptom:** QA round 1 ran the full tests gate on the pre-merge settled tip
  (exit 1, wall `2760s`, load `22 -> 3`, 841 files / 5,620 tests, sweep
  5,576 pass / 6 fail) and hit 60s timeouts in four files:
  - Finding 1 (red in sweep and retry, and in QA's isolated rerun at load
    `2.13` at `63-92s`): `test/kernel/run-config-fixtures.test.ts` cases
    "passes pre-flight through the fake acpx profile: base.yaml" (`103.1s`),
    "variant.yaml" (`90.4s`), and "refuses a variant that drops a required
    alias" (`95.5s` sweep, `79.4s` retry).
  - Finding 2 (red in sweep at load `22`, green on retry):
    `test/harness/acpx-compact.test.ts` (`60.9s` vs `60_000ms` cap),
    `test/harness/acpx-raw-route.test.ts` (`118.3s`), and
    `test/kernel/preflight-5.test.ts` (`60005ms`).
- **Evidence:** on the `a5a4a28144`-merged tree (20-core host), the 63-92s
  low-load timeout in `run-config-fixtures.test.ts` did not reproduce:
  solo runs completed in `6.70s` (load `14.07`), `7.32s`, `10.36s`,
  `10.55s`, and `9.57s` via `run-tests.ts`; 6 concurrent copies at load
  `10.87 -> 11.99` passed 6/6 with wall `10.07-27.24s` (up to ~4x slowdown
  from concurrency alone). Each preflight case creates a temp git repo and
  probes two `fake-acpx` models (3 stub spawns each under
  `PROBE_TIMEOUT_SEC = 120` in `src/harness/acpx/probe.ts`). Post-edit
  focused `bun scripts/run-tests.ts` run of all four files passed 35/35
  (wall `13.8s`, load `8.19 -> 10.62`: `acpx-compact` `13.4s`,
  `run-config-fixtures` `7.7s`, `preflight-5` `7.5s`,
  `acpx-raw-route` `3.7s`).
- **Class:** misconfigured (60s runner cap and `win32`-only or absent
  `setDefaultTimeout` on multi-spawn ACP stub and preflight-fixture tests
  whose underlying probe timeout is `120s`); also flaky under multi-worktree
  load (4x concurrency slowdown measured on `run-config-fixtures`).
- **Escape path:** each file's `setDefaultTimeout(180_000)` still terminates
  a genuine hang and reddens the file; `scripts/run-tests.ts` retries failed
  files once with reserved headroom (`33a20b448`), and
  `config/test-quarantine.json` plus `flaky` gate adjudication cover repeat
  offenders.
- **Disposition:** fixed in `full-tests-gate-failures-repair` round 2, not
  quarantined: added/raised `setDefaultTimeout(180_000)` in
  `test/kernel/run-config-fixtures.test.ts`,
  `test/harness/acpx-compact.test.ts` (`60_000` -> `180_000`),
  `test/harness/acpx-raw-route.test.ts` (cross-platform, previously
  `win32`-only `60_000`), and `test/kernel/preflight-5.test.ts`.
  `test/kernel/record-index.test.ts` also carries `setDefaultTimeout(180_000)`
  from `a5a4a28144`.

## 20. Nested gate without semaphore inherits enclosing `FACTORY_GATE_CPUS`

- **Symptom:** `test/kernel/semaphores.test.ts` "exports no CPU share to a gate
  that holds no semaphore" failed inside a semaphore-holding gate run: the
  nested gate printed the enclosing gate's `FACTORY_GATE_CPUS` (for example
  `"3"`) instead of `"unset"`.
- **Evidence:** kernel-run `state-steering` failure in record `00333` (steer
  `tester-17`). Reproduced directly before the fix with
  `FACTORY_GATE_CPUS=3 bun test test/kernel/semaphores.test.ts`:
  `Expected: "unset"`, `Received: "3"` at `test/kernel/semaphores.test.ts:432`.
- **Class:** buggy (`gateCpusEnv` in `src/kernel/gates-cpus.ts` returned
  `undefined` instead of `{ [GATE_CPUS_ENV]: undefined }` when a gate held no
  semaphore, so `runProcess` inherited the parent process's
  `FACTORY_GATE_CPUS` rather than deleting it; `runGateUnheld` also typed
  `extraEnv` / `commandEnv` as `Record<string, string>`).
- **Escape path:** `gateCpusEnv` now matches `gateDeadlineEnv`
  (`src/kernel/gates-deadline.ts`): when `semaphores` is `undefined` or no
  held semaphore has a positive limit, it returns
  `{ [GATE_CPUS_ENV]: undefined }`, which `runProcess` (`src/core/proc.ts`)
  deletes from the child environment. A semaphore-holding gate still sets its
  own derived `FACTORY_GATE_CPUS`, overriding any inherited value.
- **Disposition:** fixed by `gate-cpu-share-clear`.

## 21. QA r3 `655e75a96c` gate regressions from `invocation-schema` (`8fb6d6f8b`) and `agent-timeout-single-grace`

- **Symptom:** after base advance onto `invocation-schema` (`8fb6d6f8b`), QA
  round 3's full tests gate on `655e75a96c` was red (exit 1, wall `3245.7s`,
  load `16.75 -> 16.56`, 5,555 tests / 832 files; sweep 4 fails, retry red on
  2 files):
  - `test/kernel/agent-delivery-guard.test.ts` (2 cases, lines 106 and 142):
    `expect(repair).not.toContain("verdict:")` failed in sweep, retry, and solo
    because the launch folder now embeds `steps/<step>/schemas/outcome.schema.yaml`.
  - `test/kernel/tier-fallback-assess-first.test.ts` (1 case,
    `renders an overlaid launch-folder block with the edited fallback note`):
    threw `missing field description include/fields/outcome/status.md` in
    `prepareTurn` (`src/kernel/agent/turn-start.ts:59`) during sweep, retry,
    and solo.
  - `test/kernel/agent-timeout-single-grace.test.ts`: sweep-failed once
    (`198.17ms`, load ~17) and passed on gate retry and QA solo (5/5 in
    `2.04s`).
- **Evidence:** reproduced deterministically on `51edb4e42` before edits:
  `tier-fallback-assess-first.test.ts` failed 1/6 with
  `missing field description include/fields/outcome/status.md`;
  `agent-delivery-guard.test.ts` failed both `not.toContain("verdict:")`
  assertions because `turn-start.ts:73` fell back to the wide `outcomeSchema`
  when the test omitted `spec.outcomeSchema` (production callers in
  `flow-turn.ts` and `boundary-architect.ts` pass narrowed schemas).
  `tier-fallback-assess-first.test.ts` replaced `t.runtime.prompts` with
  `builtinDir: fixtureDir` containing only `top/messages/resume.md` and
  `top/messages/launch-folder.md`, dropping `include/fields/outcome/*.md`.
  Post-edit focused `bun scripts/run-tests.ts` run of all three files passed
  16/16 (`14.7s`, load `7.24 -> 8.41`: `tier-fallback-assess-first` `14.3s`,
  `agent-delivery-guard` `11.8s`, `agent-timeout-single-grace` `2.3s`).
- **Class:**
  - `agent-delivery-guard.test.ts` and `tier-fallback-assess-first.test.ts`:
    buggy test fixtures (omitted the narrowed `outcomeSchema` / replaced
    the builtin prompt library instead of layering a repo overlay) exposed
    by `invocation-schema` (`8fb6d6f8b`).
  - `agent-timeout-single-grace.test.ts`: flaky (single load-~17 sweep fail at
    `198.17ms`; passed gate retry, QA solo 5/5 in `2.04s`, and focused run in
    `2.3s`).
- **Escape path:** `scripts/run-tests.ts` retries failed files once with
  reserved headroom (`33a20b448`); repeated failures stay red, and
  `config/test-quarantine.json` plus `flaky` gate adjudication cover repeat
  offenders. For `agent-delivery-guard` and `tier-fallback-assess-first`, the
  launch-folder schema and field-description bijection now run against the
  actual per-step schema and shipped prompt field files.
- **Disposition:**
  - `agent-delivery-guard.test.ts`: fixed in `full-tests-gate-failures-repair`
    round 3 by passing `outcomeSchema: OUTCOME_SCHEMAS.implement` and
    `outcomeSchema: OUTCOME_SCHEMAS.architect` in parts 5 and 6.
  - `tier-fallback-assess-first.test.ts`: fixed in
    `full-tests-gate-failures-repair` round 3 by switching to
    `loadPrompts(t.runtime.configs.process, fixtureDir, ...)` with a
    `.factory/prompts` repo overlay layer (avoiding `packageRoot` reads so
    test-policy lint stays green).
  - `agent-timeout-single-grace.test.ts`: closed on evidence with no timing
    change; retry absorption is the disposition for this single load-~17 sweep
    flake. No cases needed quarantine.

## 22. Loaded `agent-flow` and `merge-landing` outrun suite and test bounds

- **Symptom:** on a host at load 20-30, `agent-flow` and `merge-landing` hit
  `tests gate: suite deadline 600s exceeded`, and a few tests hit their 30s or
  60s bounds; the same tests passed alone.
- **Evidence:** measured on a 20-core host at load 25-33: `agent-flow` green in
  1015s and `merge-landing` green in 561s. Three concurrent copies of the 37
  tightest files (load up to 70) timed out cases in `merge-first-dispatch`,
  `flow-qa`, `merge-gate-retry`, `upscope-merge-follow-up` (60s),
  `gate-processes` (30s), `saga-boundary` and `saga-e2e` (120s).
- **Class:** misconfigured (the 600s direct-run default and the 900s gate walls
  sat below the loaded suite wall; per-case hang bounds sat at two to three
  times the idle duration).
- **Escape path:** `DEFAULT_SUITE_TIMEOUT_SEC` and the `agent-flow` and
  `merge-landing` gate walls are 1800s; the per-case bounds in those 37 files
  are at least 180s (300s for the three slowest files). The single focused
  retry keeps its 120s headroom, so a red heavy file can still exhaust it.
- **Disposition:** fixed by `cicd-repair-9`. No cases needed quarantine.

## 23. `preflight-warns` r2 `1499344bf` delivery-guard repair-prompt cases

- **Symptom:** on a `git archive` copy of `1499344bf`, two repair-prompt
  cases in `test/kernel/agent-delivery-guard.test.ts` failed:
  `delivery guard > omits the verdict and decision lines when a bare done
  delivers` and `delivery guard > keeps the decision line but no verdict in
  an architect repair`.
- **Evidence:** record `01257-i4-preflight-warns-implement-r2` reports
  `test/kernel/agent-delivery-guard.test.ts` 2 fails on a `git archive` copy
  of `1499344bf`, and its session log shows
  `expect(repair).not.toContain("verdict:")` failing at
  `test/kernel/agent-delivery-guard.test.ts:142:26` (line 106 for the other
  case). Both tests called `runAgentTurn` without `outcomeSchema` at
  `1499344bf`; `src/kernel/agent/turn-start.ts:136,160` falls back to the
  wide `outcomeSchema` (`src/kernel/types/outcome.ts:357`, base plus role
  fields including `verdict`), while production callers
  (`src/kernel/flow-turn.ts:193`, `src/kernel/boundary-architect.ts:106`)
  pass the narrowed per-step schema. On task tip `c5137f4c9`, which includes
  `full-tests-gate-failures-repair` (`d825dbcab`), five focused direct runs
  of the file passed 5/5 (5.25s, 9.45s, 10.56s, 14.01s, 24.51s wall). One
  direct `bun test` run during a host load average of ~41.7 timed out 4/5
  cases (both named cases at 6756.67ms and 5030.18ms, plus parts 7 and 8)
  under Bun's 5s per-test default; `scripts/run-tests-run.ts:26,140` runs
  the gate with `--timeout=60000`.
- **Class:** buggy test fixtures — both cases omitted the narrowed
  `outcomeSchema` (`OUTCOME_SCHEMAS.implement` for part 5,
  `OUTCOME_SCHEMAS.architect` for part 6) that production callers pass, so
  the launch-folder invocation schema embedded the wide outcome schema whose
  `verdict` field description contains `verdict:`. Not load-only: the
  assertion fails deterministically on `1499344bf`, independent of host
  load. The direct-run timeouts observed on the tip at load ~41.7 are
  load-only under Bun's 5s default.
- **Escape path:** the launch-folder schema and field-description bijection
  run against the actual per-step schema and shipped prompt field files;
  `scripts/run-tests.ts` retries failed files once with reserved headroom
  (`33a20b448`), and `config/test-quarantine.json` plus `flaky` gate
  adjudication cover repeat offenders. The two cases now pass the narrowed
  schema as production callers do and fail if the repair prompt embeds
  `verdict:` again.
- **Disposition:** fixed on the task tip by `full-tests-gate-failures-repair`
  (`d825dbcab`) in parts 5 and 6; verified in isolation on `c5137f4c9`; no
  quarantine and no timing change. The load-only direct-run timeouts are
  closed on evidence with no timing change: the suite runner's 60s per-test
  timeout replaces Bun's 5s default on gate runs.

## 24. Hanging acpx stubs exit 13 on Bun 1.5.0

- **Symptom:** after passing the `655e75a96c` sweep, five cases went red on
  `b1bbea9c1e`, identically in solo runs, each within 600ms:
  - `test/harness/acpx-adapter-harness-3.test.ts`, "keeps an abort timeout over
    a parsed result": stop `done` instead of the abort timeout.
  - same file, "names the response tier when silence outlives the first-frame
    bound": `infra` `crash` (`exit 13`) instead of the response timeout.
  - same file, "ends a silent unprobeable turn at the no-progress tier instead
    of waiting for abort": ended after `131ms`, below two no-progress rounds.
  - same file, "abort kills the prompt child and reports cancelled": `crash`
    (`exit 13`) instead of `cancelled`; not named in concern `c-f2ce4415df`.
  - `test/kernel/probe-kernel-wall.test.ts`, "an acpx silent turn ends at the
    no-progress tier naming unprobeable": cause `crash` instead of `timeout`.
- **Evidence:** all five reproduced in isolation on `c5137f4c9e` at load 11 with Bun `1.5.0`. A
  script holding only `await new Promise(() => {})` exits 13 there ("Detected
  unsettled top-level await"). The host's Bun binary was replaced on 2026-12-22
  at 21:31Z, between the green QA round (ended 20:25Z) and the red one (22:20Z),
  while `package.json` still pinned the previous release. After the fix both files passed 20/20
  in five consecutive runs (25.9s-35.9s, load 32 -> 15).
- **Class:** all five buggy (test stubs relied on a never-settling top-level
  await to keep the process alive). None is flaky or load-dependent.
- **Escape path:** all five hang through `STUB_HANG`
  (`test/helpers/stub-exe.ts`), whose interval keeps the stub alive until the
  harness kills it; a harness that never kills it still reds at the case bound.
- **Disposition:** all five fixed in `acpx-harness-probe-repair`; no timing
  budget changed, none quarantined.

## 25. A gate the host failed was judged as the task's

- **Symptom:** a gate that timed out under load was adjudicated as if the task
  had caused it, which fed per-case timing repairs since iteration 1.
- **Evidence:** entries 10 to 22. A timed-out gate or a refused semaphore wait was retried beside the same peers, and a host-killed gate (`exit 137`, or a signal) was an ordinary red. `c-6ee2a6457c`: two slow gates hold
  `tests-gate` at once while `scripts/run-tests.ts` gives slow suites one host
  slot, so the second waits inside its own wall (`slotWaitBudgetMs`,
  `remainingSuiteTimeoutSec`); direct runs measured total against test wall at
  1813 s against 967 s (`agent-flow`), 1605 s against 568 s (`merge-landing`)
  and 1479 s against 159 s (`cli-tooling`).
- **Class:** buggy (host failure and tree failure were not told apart).
- **Escape path:** a gate that times out, cannot start, is killed by the host or
  is refused its semaphore wait runs once more holding every slot of its
  semaphores, before any adjudication (`src/kernel/gate-alone.ts`). A pass
  alone is green with a host-load note; a host failure alone goes to the infra
  turn with both logs. The wait for every slot is bounded at one hour. The hold
  covers this kernel's gates only: test runs other processes start still share
  the host slots, and a gate naming no semaphore just runs again.
- **Disposition:** fixed by `gate-rerun-alone`.
  - `c-6ee2a6457c`: valid. The run alone leaves no peer gate to queue behind, so
    a queue-only failure clears with a load note. No wall changed and no suite
    was split.
  - `01216-i4-full-tests-gate-failures-repair-qa-r3#3`
    (`merge-conflict-parks.test.ts`, `merge-conflict-steward.test.ts` at the
    60 s cap): widened bound. `cicd-repair-9` (`1499344bf`) raised their
    per-case bounds to 180 s; no further per-case change. A later sweep red in
    either file is judged by the run alone.

## 26. Integration gate reds: PM delta hydration and prompts render inventory

- **Symptom:** on merged base tip `b444b4665` the slow gates stayed red:
  `test/kernel/pm-delta-hydration.test.ts` failed 3 of 7 (`names every change
  kind, omits unchanged tasks, and shrinks the recorded bytes` — secondPrompt
  33110 bytes against firstPrompt 33024; `omits a task the accepted first turn
  created, once derive registers it` — the visible prompt still contained
  `- created |`; `keeps naming a change after a rejected rung, because the
  baseline did not advance` — the visible prompt still contained `- keep |`),
  and `test/cli/prompts.test.ts` failed 2 of 14 (`writes one file per render
  under --out` saw an extra `cleanliness-revision.md`; `factory prompts config
  guide > runs each documented command and prefers the repo shadow over the
  process promptsDir` expected `prompts: 59 render(s)` and received 60).
- **Evidence:** both reproduced in isolation on `b444b4665` (pm-delta 4 pass /
  3 fail; prompts.test.ts plus prompt-contract-dry-run.test.ts 2 fail). The PM
  cases failed because a resumed turn rendered both asks eagerly into one
  launch-folder step directory: the resumed ask prepared the `task_changes`
  delta, then the `resumed-denovo` fallback (absent a template, the initial
  `pm` prompt) prepared the full `existing_tasks` list into the same folder,
  so the visible prompt read the full list. The prompts cases failed because
  the test's hardcoded `CONFIGURED_PROMPTS` list omitted the messages template
  `cleanliness-revision` that `7c8770e9d` moved into `top/messages` and added
  to `RAW_PROMPTS`.
- **Class:** both buggy, deterministic in isolation; neither is load-only or
  flaky. The PM cases are a launch-folder eager-preparation bug; the prompts
  cases are a stale hardcoded test inventory.
- **Escape path:** the resumed turn's fallback de-novo ask renders lazily only
  when a lost resume takes it, so the resumed ask's prepared files are not
  clobbered and the excluded fallback content is not visible in the resumed
  ask. The prompts test derives its expected render names from
  `dryRunRenderNames`, the dry run's single render-inventory definition, rather
  than a duplicated list and count.
- **Disposition:** fixed on the task tip; the 3 pm-delta cases and the 2
  prompts cases pass, with no quarantine and no timing change. The acpx
  abort/silence cases named in concern `c-2d37230a3a` are out of this task's
  scope and remain owned by `acpx-harness-probe-repair` (entry 24).

## 27. Provider retry notices held a silent turn to the abort wall

- **Symptom:** during a network outage a turn with `noProgressMs` 60000 ended
  on `abort timeout 300000ms exceeded` instead of the no-progress tier.
- **Evidence:** the acpx stream carried only `session_info_update` frames with
  `_meta["opencode/retry"]`, in pairs: the error (`provider.transport`,
  `EAI_AGAIN`), then `null` when the next attempt starts.
  `src/harness/acpx/turn/process-run.ts` counted every stdout chunk as
  progress. A test emitting only such pairs ended on tier `abort` before the
  fix.
- **Class:** buggy (liveness notices counted as turn progress).
- **Escape path:** `test/harness/acpx-turn-liveness.test.ts`, "ends a turn
  receiving only provider retry notices at the no-progress tier" and "counts
  genuine frames that arrive with retry notices as progress".
- **Disposition:** fixed by `acpx-harness-probe-residual`. Only a complete line
  that is not an `<agent>/retry` notice restarts the tiers; the tier still ends
  the turn after three silent `noProgressMs` windows.
- **Residual from entry 24** (`c-3926542f79`, debt
  `01377-i4-infra-wait-default-implement-r1#1`): the five cases are buggy, fixed
  there, and stay fixed. Their two files and the liveness file passed 28/28 in
  five consecutive runs (32.2s-38.4s, load 5.7-10.8); none is quarantined and no
  timing budget changed.
- **Slow gates** (`fc-75a10a27d6`, `fc-c4e56cbbb5`, `fc-0b62ad3928`,
  `fc-3768d3d089`, `fc-8c71e5dd9f`): `agent-flow` 930 pass, 0 fail;
  `runtime-harness` 820 pass, 28 skip, 0 fail. No red remains.

## 28. A review turn committed its scratch copies

- **Symptom:** the `prompt-source-trimming` review rung copied base and goal
  prompts into `.review-tmp/` inside its worktree, and the turn-end commit
  swept the copies into the task branch.
- **Evidence:** `eadf5b938 factory: prompt-source-trimming review r1` adds 480
  files under `.review-tmp/`; `2875c8168 factory: prompt-source-trimming
  implement r2` deletes them, so they remain in that branch's history.
- **Class:** misconfigured (the turn-end commit stages every unignored file,
  and no ignore rule covered review scratch).
- **Escape path:** `test/kernel/scratch-staging.test.ts`, "a review turn's
  commit omits its .review-tmp copies under this repository's ignore rules".
- **Disposition:** fixed by `review-tmp-not-committed`: the root `.gitignore`
  ignores `.review-tmp/` at any depth. The task landing squashes the branch
  (`src/kernel/integrate/landing.ts`), so the copies do not reach the landed
  commit.

## 29. Agy turns delivered no outcome (iteration 1)

- **Symptom:** all 17 iteration-1 implementer turns on `agy` (`gemini-helium`)
  ended without a delivered outcome: 14 stopped `done` with no outcome written
  and no fenced YAML block after the outcome repair call, ending
  `outcome.status: failed`, summary `invalid outcome: no outcome after repair`,
  and parked `failed`; 3 stopped `infra: crash` (`exit 5` or `exit 130`,
  `-32002 Resource not found`).
- **Evidence:** the 14 `implementerFailure` entries in
  `iterations/1/metrics.yaml`: `records/00019-i1-gates-green-implement-r1`,
  `records/00062-i1-cicd-repair-1-implement-r1`,
  `records/00073-i1-launch-folder-implement-r1`,
  `records/00093-i1-gate-scratch-reclaim-implement-r1`,
  `records/00107-i1-codereview-skip-empty-implement-r2`,
  `records/00129-i1-cicd-repair-2-implement-r1`,
  `records/00161-i1-cicd-repair-3-implement-r2`,
  `records/00176-i1-reclaim-sweep-points-implement-r3`,
  `records/00234-i1-split-allowlisted-oversized-files-implement-r1`,
  `records/00245-i1-prompt-contract-check-implement-r2`,
  `records/00266-i1-reclaim-sweep-points-implement-r1`,
  `records/00275-i1-retry-failing-ci-repair-3-implement-r1`,
  `records/00293-i1-cicd-repair-6-implement-r1`,
  `records/00312-i1-prompt-contract-check-implement-r1` (each carries
  `repairFindings: no outcome written to the outcome path and no fenced YAML
  block in the final message` and two `agy` attempts); their parks are
  `00025`, `00066`, `00081`, `00096`, `00113`, `00131`, `00165`, `00178`,
  `00237`, `00247`, `00270`, `00278`, `00298`, `00320` (e.g.
  `records/00025-i1-gates-green-park-r1`). The 3 crashes:
  `records/00308-i1-cicd-repair-7-implement-r1`,
  `records/00317-i1-launch-folder-implement-r1`,
  `records/00328-i1-gate-scratch-reclaim-implement-r2`.
- **Class:** misconfigured (implementer aliases bound to `agy` /
  `gemini-helium`; acpx denied exec without `--approve-all` and agy's file
  tools stayed cwd-only, so it could not write the outcome path outside the
  worktree and the same-leg repair could not either).
- **Escape path:** outcome repair ask on the same agy leg, then a `failed`
  park with the branch kept (e.g. `00025-i1-gates-green-park-r1`); the last
  one parked `prompt-contract-check` (`00320-i1-prompt-contract-check-park-r1`),
  which `prompt-contract-finish` later recovered.
- **Disposition:** fixed by main `861364f89` ("config: move implementers off
  agy; ignore agy stray skill; outcome fallback in wire prompt"), which moved
  `implementer`/`implementer-b` to omp and added the outcome fallback to the
  wire prompt; `9823fff2d` later re-activated agy only after a canary proved
  an agy turn can write the outcome outside cwd through `run_command` under
  `--approve-all` while `view_file` stays blocked. No agy turn after
  iteration 1 carries the no-outcome finding: of 51 later agy turns, 47 ended
  `done` and 4 are the iteration-4 orphan crash closures in entry 31.

## 30. Readiness timeouts ended the iteration-3 launch

- **Symptom:** four iteration-3 turns stopped `infra` with `omp RPC timeout
  waiting for ready (60000ms)` and the launch ended after them:
  `records/01062-i3-shakedown-assess-zero-cost-qa-r2`,
  `records/01069-i3-full-tests-gate-failures-repair-implement-r2`,
  `records/01071-i3-pm-r1`, `records/01074-i3-plancheck-r1`.
- **Evidence:** `iterations/3/summary.md` Waste (4 of 9 `structureInfra`
  entries; the launch ended); no shipped run config set `onInfra`, so the
  default `stop` applied; task `infra-wait-default`; merge record
  `records/01502-i4-infra-wait-default-merge-r1`, commit
  `396557bd33b466e21f9a994f34c37969509f9105`.
- **Class:** misconfigured (default `onInfra: stop` with no shipped run config
  set to wait, so readiness timeouts on a loaded host ended the launch).
- **Escape path:** `infra-wait-default` retries readiness outages by default:
  same leg then the next with growing pauses (`src/kernel/outage-retry.ts`,
  `src/kernel/dispatch-infra-wait.ts`, `src/kernel/launch-bounds.ts`), charged
  to no turn count while other ready tasks keep dispatching; past the
  configurable total wait the launch ends resumable with one operator message.
  Tests `test/cli/launch-bounds.test.ts` and `test/harness/fallback.test.ts`;
  schema `config/schemas/run.schema.json`.
- **Disposition:** fixed by `infra-wait-default` (`396557bd3`, merged in
  iteration 4 by record `01502`), carried into the promoted build (`8a8afcb41b`
  contains it).

## 31. Opencode network outage and crash closures (iteration 4)

- **Symptom:** 10 of the 12 iteration-4 wasted turns were `structureInfra`:
  5 `infra: network` (`No internet connection: couldn't reach opencode.ai
  (getaddrinfo EAI_AGAIN)`): `records/01307-i4-pack-links-only-implement-r1`,
  `records/01334-i4-preflight-warns-implement-r2`,
  `records/01338-i4-records-root-wire-redaction-implement-r1`,
  `records/01346-i4-acpx-harness-probe-repair-implement-r1`,
  `records/01350-i4-opencode-qa-rebind-reprobe-qa-r1`; and 5 `infra: crash`:
  `records/01332-i4-invocation-schema-single-encoding-implement-r1`,
  `records/01343-i4-validate-parity-implement-r1`,
  `records/01353-i4-delivery-guard-repair-prompt-repair-implement-r1`,
  `records/01356-i4-gate-rerun-alone-implement-r1`,
  `records/01359-i4-infra-wait-default-implement-r1`.
- **Evidence:** `iterations/4/summary.md` Waste and `end.yaml` stops. The
  network turns had agy crash/refusal or none first, then repeated
  `opencode-go/deepseek-v4.1-flash` (`01307`, `01334`, `01338`, `01346`) or
  `opencode-go/muse-ember-1.1` (`01350`) attempts failing DNS to
  `opencode.ai`; `01334`/`01338`/`01346` also show agy failing to resolve
  `oauth2.googleapis.com` first. `01353` ended `seam cleanup did not settle
  after infra:network ... process table unavailable or ownership unproven`.
  `01332`, `01343`, `01356` and `01359` are unended records left by launch
  `9f199176` and closed by recovery at `2026-12-23T01:11:21.427Z` with
  `orphan.reason: record left unended by a dead launch`; the launch log
  `logs/run-20261222T152331757Z-fceac5.log` shows an operator signal at
  `01:00:17Z` draining, then aborting in-flight turns, then forcing exit.
- **Class:** flaky (external DNS/network outage to `opencode.ai`; the four
  orphan closures are the force-exited launch being closed by recovery).
- **Escape path:** the harness's attempt chain retries legs, an infra stop
  ends the turn and keeps the launch resumable, and recovery closes unended
  records as `infra: crash` so the step is re-dispatched; in the promoted
  build `infra-wait-default` bounds and retries infra waits by default, and
  entry 27's `acpx-harness-probe-residual` keeps provider retry notices from
  holding a silent turn to the abort wall.
- **Disposition:** the outage is external; the product-side fixes are
  `infra-wait-default` (`396557bd3`, promoted base `8a8afcb41b`) and
  `acpx-harness-probe-residual` (entry 27). The four orphaned tasks were
  committed and continued after recovery (`01362`, `01363`, `01364`,
  `01365`).

## 32. QA turns without a verdict

- **Symptom:** six QA turns across iterations 4–5 ended the first attempt
  without writing the verdict: two after promotion
  (`records/01968-i5-prompt-migration-architect-qa-r3`,
  `records/02113-i5-cicd-repair-10-qa-r1`), two pre-barrier in iteration 5
  (`records/01780-i5-bun-pin-qa-r1`,
  `records/01801-i5-milestone-cancelled-member-qa-r1`), and two in iteration 4
  (`records/01543-i4-acpx-harness-probe-residual-qa-r1`,
  `records/01623-i4-validate-parity-qa-r1`). The outcome repair ask recovered
  the verdict (`repairFindingsResolved: true`), but each turn counts as
  `structureOutcomeChannel`.
- **Evidence:** each `end.yaml` carries `repairFindings: no outcome written to
  the outcome path and no fenced YAML block in the final message (missing
  deliverable: verdict)`, `asks: [outcome]`, and two attempts both
  `stop.kind: done` on harness `opencode`; the repaired outcome file holds
  the verdict. All six ran `opencode/subq-savant-1.4-free`. In `01968` and
  `02113` the first attempt ended its turn with a background `package-gates`
  shell still in flight ("The second package-gates run is still in flight;
  I'll resume when it reports" / "Waiting on the `agent-flow` and
  `kernel-contracts` re-runs ... before writing the acceptance outcome")
  before writing the outcome; the repair prompt then wrote and validated it.
- **Class:** flaky (the bound `opencode/subq-savant-1.4-free` QA route
  intermittently ends its turn before writing the verdict; the validation
  command cannot force a write).
- **Escape path:** the kernel's outcome repair ask (`asks: [outcome]`) recovers
  the verdict in a second attempt; the launch-folder validation command
  reports a bad outcome but is only self-check.
- **Disposition:** fixed by the owner's rebindings of the `qa` alias
  (`46021e0a8`: primary `opencode/deepseek-v4.1-flash-free` instead of
  `opencode/subq-savant-1.4-free`; `84a720640`: OpenCode Go fallback
  `opencode-go/deepseek-v4.1-flash` instead of
  `opencode-go/subq-savant-1.4`) and by task `qa-ends-with-verdict`: the QA ask
  says a turn ends only after the verdict is written, and that a command still
  running is waited for or stopped first. The earlier fixes did not cut the
  rate: `validate-parity` (with `invocation-schema`), the per-step validation
  command and flat schema in the launch folder (`758de6192`, in promoted base
  `8a8afcb41b`), and the migrated QA prompt from `prompt-migration-delivery`
  (`02022`, `d0af4e1a0`); `02113` runs on base `2af7d5044`, which contains
  both, and the six turns still recurred.
- **Count by the model that ran the turn** (`attempts` in the turn record, not
  the configured alias; the model is that of the attempt that completed, or of
  the last attempt when none did). "Without a verdict" means the completed
  attempt wrote none and needed the outcome repair ask. Before the rebindings
  is every `qa` turn of iterations 4–5; after them is every `qa` turn from
  `02359` to `02419` (iteration 6). All of these turns ran before
  `qa-ends-with-verdict` landed, so the count after the rebindings measures the
  rebindings alone.

| model | before: turns | before: without a verdict | after: turns | after: without a verdict |
| --- | ---: | ---: | ---: | ---: |
| `opencode/subq-savant-1.4-free` | 51 | 6 | 0 | — |
| `opencode-go/subq-savant-1.4-free` | 6 | 0 | 0 | — |
| `opencode/deepseek-v4.1-flash-free` | 0 | — | 4 | 0 |
| `opencode-go/muse-ember-1.1` | 41 | 0 | 3 | 0 |
| all | 98 | 6 | 7 | 0 |

  One `muse-ember-1.1` turn before the rebindings (`01350`) ended `infra` with
  no completed attempt and no verdict (entry 31); it is not one of the six.
  The fallback `opencode-go/deepseek-v4.1-flash` has completed no QA turn: its
  one attempt, and the `deepseek-v4.1-flash-free` attempt before it, ended
  `infra` on quota in `02397`, which `muse-ember-1.1` finished. Seven turns are
  under the 10-turn floor of the measurement below, so 0 of 7 is not yet a rate.

## 33. A cancelled milestone member held the promote barrier

- **Symptom:** `foundation-promote` could not become ready because its
  dependency milestone `agent-folder` held a cancelled member,
  `launch-folder`; the kernel counted the cancelled member as never satisfied,
  so the barrier and the open tasks behind it waited and no record or log
  named the dead edge.
- **Evidence:** `records/01087-i4-launch-folder-cancel-r1` (`cause.kind: note`:
  done-when met on `ab0d86b27`, the running build's sync check blocks its
  branch, `launch-folder-land` lands the same work from a fresh cut);
  `iterations/5/summary.md` Attention #1 / `context-data.json#planCheck`
  (plan-check blocker); `iterations/5/summary.md` Architect.
- **Class:** buggy (dependency satisfaction treated a cancelled milestone
  member as unsatisfied forever; the task-graph check reported an edge that
  can never be satisfied and told nobody).
- **Escape path:** the PM names the milestone's member tasks in place of the
  milestone in `tasks/foundation-promote.md` (`launch-folder-land`,
  `folder-reclaim`, `launch-diffs`, `pack-links-only`,
  `records-root-wire-redaction`); the kernel fix makes `depSatisfied`
  (`src/kernel/derive/shared.ts:114`) and `stoppedMilestoneDepFindings`
  (`src/kernel/task-deps.ts:89`) agree: a milestone dependency holds when
  every non-cancelled member is merged, finished or retired by a landed
  continuation and at least one member is; a parked member with no landed
  continuation still blocks; a cancelled task named by its own slug behaves
  as today.
- **Disposition:** fixed by `milestone-cancelled-member`, merge record
  `records/01824-i5-milestone-cancelled-member-merge-r1`, commit
  `08b285c73ef850080dc4d202115e12e3085ac952` (changelog follow-up
  `milestone-cancelled-member-changelog-entry`); the barrier then opened and
  `foundation-promote` finished at `records/01845-i5-foundation-promote-finish-r1`
  (promoted base `8a8afcb41b`).

## 34. PM self-check reported edits nobody made

- **Symptom:** the PM validation command failed with `[pm/kernel-repair]` on
  `cicd-repair-11`, a file the turn had not touched. The turn could not clear
  it; it cost repeated validation runs and a stop to investigate.
- **Evidence:** record `02437-i6-pm-r1`, concern 1 and summary: the facts file
  `taskSnapshot` held `<records root withheld>` where the file on disk carries
  the real path; md5 and mtime of the file unchanged across three runs
  (`c-87a0208ed6`).
- **Class:** buggy (the folder's redacted copy was compared with the
  unredacted file).
- **Escape path:** every check that compares a task file before and after the
  turn (`src/kernel/pm/reconcile.ts` and the route validators) read that
  difference as an edit, for any task file naming the records root. The kernel
  compares its own unredacted texts, so only the self-check was wrong.
- **Disposition:** fixed by `pm-self-check-parity`. Folder facts keep the
  replaced text and, beside it, a digest of the whole file and one of the file
  without its dependencies; the self-check takes the exact text from the file
  on disk where a digest proves it (`src/kernel/acceptance/task-originals.ts`).
  Facts without digests leave such files to the kernel and name them.

## 35. A full `/tmp` turned a checks run red

- **Symptom:** a tests gate failed 15 cases with `ENOSPC`, and the following QA
  turn rejected the tree although it had changed nothing.
- **Evidence:** record `02416-i6-prompt-code-compact-checks-r2`: all failures
  in `test/scripts/run-tests-cached*` under `/tmp/run-tests-cached-*`; `/tmp`
  was a 9.8G tmpfs at 100%. The same tree passed
  `02423-i6-prompt-code-compact-checks-r2`.
- **Class:** misconfigured (host out of disk space, no fault of the tree).
- **Escape path:** free space is checked at launch only; space that runs out
  later shows as red tests, and the rerun-alone rule of entry 25 does not see a
  full disk. The QA turn in between (`02419-i6-prompt-code-compact-qa-r2`) is
  the incorrect rejection.
- **Disposition:** host failure, settled by the decider's `unrelated`
  adjudication (`02417-i6-prompt-code-compact-decide-r2`) and the rerun.
  Parked: the space is the owner's to clear, and the factory does not delete
  what it did not create.

## 36. Gaps nothing reaches grew into two task chains

- **Symptom:** a concern about a case that nothing shipped, configured or run
  produces became a task, whose own turns raised the next such concern: five
  follow-ups on the tree-inputs lint, then six guards on the schema evaluator.
- **Evidence:** lint chain after `tree-inputs-coverage-check`:
  `tree-inputs-coverage-forms` (`5d9466840`), `tree-inputs-env-forms`
  (`b1b959177`), `tree-inputs-env-aliases` (`147f47427`),
  `tree-inputs-env-flow-forms` (`f881834f9`) and the fact-finder
  `tree-inputs-env-trace-boundary` (record
  `02302-i5-tree-inputs-env-trace-boundary-finish-r1`). Evaluator chain:
  `evaluator-allof-guard` (`6ca67d6a8`), `evaluator-union-guard`
  (`38f74acbf`), `evaluator-contains-guard` (`244de01da`),
  `evaluator-propertynames-guard` (`36368cd72`),
  `evaluator-contains-propertynames-guard` (`5112072d0`) and
  `evaluator-typed-enum-guard` (`8c163024c`), about 1,300 net lines for
  constructs no schema an agent gets uses (record `02684-i8-architect-r1`).
- **Class:** buggy (the PM could close a concern only as stale, so a real gap
  that nothing reaches had no way out but a task).
- **Escape path:** a wrong closure is reopened by the architect with a plan
  bullet or by an operator steer. A launch keeps the old instruction until it
  loads the new one; until then the plan limit under `debloat` forbids such
  tasks.
- **Disposition:** fixed by `pm-closes-unreached-gap`. The lint chain's tracer
  is already replaced by `tree-inputs-plain-rule` (`cdb442427`).

## 37. A missing prompt passed a launch without an overlay

- **Symptom:** a process file that named a prompt no layer has passed the
  launch when no layer added to the shipped templates; the first turn that
  needed the prompt could not start. `factory validate` caught it only for the
  architecture and PM flow steps.
- **Evidence:** `configPromptContractFindings` returned before the
  required-prompt check when no layer had prompt content
  (`src/kernel/prompt-contract.ts`, since `ea9b94ca3`).
- **Class:** buggy (the required-prompt check ran only with an overlay).
- **Escape path:** correct the prompt name in the process file and relaunch.
- **Disposition:** fixed by `missing-prompt-refused`.

## 38. Tests red only on Windows or macOS in PRs 103 and 104

- **Symptom:** three pull-request CI runs on PRs 103 and 104 failed on the
  Windows or macOS leg while the Linux legs and our gates passed: Windows and
  macOS in run `51553634669` (`8188dd814`), macOS in run `51563996808`
  (`6708ab1df`), and Windows in run `51592851507` (`98818e405`).
- **Evidence:**
  - Windows job `159331791340`
    (`test/kernel/prompt-contract-sample-values.test.ts:258`): the "names a
    ... when it holds the failing variable" cases found the overlay with
    `path.endsWith("<stem>.md")`; the fixture returns Windows paths with
    backslashes, so `file` was `undefined` and the expected finding did not
    match.
  - macOS jobs `159331791271` and `159366187761`
    (`test/kernel/prompt-contract-sample-values.test.ts:411`): the filtered
    include `project-type/{{ project_type | upcase }}` with configured
    `projectType: "embedded"` resolved `EMBEDDED.md` to `embedded.md` on the
    case-insensitive filesystem, so preflight did not refuse and
    `preflightRefusal` threw "pre-flight unexpectedly passed".
  - Windows job `159462522624`
    (`test/kernel/prompt-contract-required.test.ts:159`): the broken computed
    target case wrote `prompts/include/picked/${gateTiersText()}.md`, that is
    `fast | slow.md`; `|` is not legal in a Windows filename and `writeOverlay`
    failed.
- **Class:** buggy (tests assumed POSIX path separators, a case-sensitive
  filesystem, and a Windows-legal filename).
- **Escape path:** the gates run on a Linux host, so CI on the pull request
  catches such a case first. Each red was repaired by a small test edit in the
  PR branch: normalize path separators (`6708ab1df`), skip the filtered-include
  refusal on case-insensitive filesystems (`6708ab1df` for Windows,
  `66abb049d` for macOS), and make the tiers filename platform-safe
  (`33ca9c407` skipped it on Windows; `04a86bc23` replaced ` | ` with `-` so
  the case runs everywhere).
- **Disposition:** parked. The gates run on a Linux host, CI on the pull
  request catches such a case, and each repair was a small test edit. The
  causes differed (path separators, case-insensitive file systems, a `|` in a
  file name), so no single rule would have caught them.

## 39. A stale root mirror passed every gate and reddened `main`'s CI

- **Symptom:** two of the last three pull requests from the `prompt-foundation`
  goal went red on `main`'s CI after the factory's gates had passed, and
  `skills/run-factory/config.md` was stale on the branch tip.
- **Evidence:** the hand syncs `8188dd814` (`kernel.md`) and `46792b576`
  (`config.md`); `release-check.ts --sync-only` on `70a82090c` named
  `skills/run-factory/config.md`.
- **Class:** misconfigured (the rule ran only as a step of the CI workflow, in
  no gate the factory runs).
- **Escape path:** copy the plugin's file over the root one, or bring the
  synced copy in from `main`.
- **Disposition:** fixed by `root-mirror-in-lint`: the lint gate runs the
  `--sync-only` rules on the root of the tree under test, and promote exports
  the root `package.json` and `skills/` into that tree.

## Post-foundation-promote measurement

Measured 2026-12-23 on the settled agent turns after the promote finish
(`records/01845-i5-foundation-promote-finish-r1`, seq 1845) and before this
task's implement turn (`records/02160-i5-waste-after-promote-implement-r1`):
iteration-5 records seq 1846–2159, 98 settled agent turns. Later concurrent
turns are outside this snapshot. Counts are from the kernel's own
`wasteAccounting` and `countOutcomeRepairs` over the goal records, which
reproduce the published `iterations/1/metrics.yaml` (118 agent turns, 18
wasted, 14 outcome repairs) and `iterations/4/metrics.yaml` (193 turns, 12
wasted, 2 repairs, old build `b8c263594`). One quota stop after promotion
(review, `records/01963-i5-prompt-migration-delivery-review-r2`) is reported
apart from waste; no rebutted reviews.

A population with fewer than 10 turns in a window is too small to compare.
That excludes `decide` (8 turns in iteration 1, 4 in iteration 4, 3 after
promotion), iteration 1's one-turn boundary steps (`front`, `infra`, `scout`,
`codereview`, `architect`, `planreview`, `planreturn`, `plancheck`), and
iteration 4's `plancheck` (2), `resolve` (2), `packprep` (1) and `architect`
(1). The comparable populations are `implement`, `qa`, `review` and `pm`.

### Wasted-turn share by step population

| step | iteration 1 turns | i1 wasted | i1 share | after-promote turns | post wasted | post share |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| implement | 45 | 18 | 40.0% | 30 | 0 | 0.0% |
| qa | 15 | 0 | 0.0% | 25 | 2 | 8.0% |
| review | 13 | 0 | 0.0% | 22 | 0 | 0.0% |
| pm | 29 | 0 | 0.0% | 18 | 0 | 0.0% |
| decide (too small) | 8 | 0 | 0.0% | 3 | 0 | 0.0% |
| boundary steps (too small) | 8 (1 each) | 0 | 0.0% | 0 | 0 | — |
| all | 118 | 18 | 15.3% | 98 | 2 | 2.0% |

Iteration 1's waste was 14 complete implementer failures and 4 structure
infra. Iteration 4's 12 wasted turns were 10 structure infra and 2 structure
outcome channel (`implement` 9 of 74 = 12.2%, `qa` 3 of 54 = 5.6%). After
promotion the 2 wasted turns are both structure outcome channel on `qa`; the
other five waste classes are 0.

### Outcome repairs per turn

Repairs are outcome-repair calls counted per turn (`countOutcomeRepairs`).
The implement drop to 0 happened already in iteration 4 on the old build, so
the promotion is not credited with it.

| step | iteration 1 repairs / turns = per turn | iteration 4 (old build) | after foundation-promote |
| --- | ---: | ---: | ---: |
| implement | 14 / 45 = 0.311 | 0 / 74 = 0.000 | 0 / 30 = 0.000 |
| qa | 0 / 15 = 0.000 | 2 / 54 = 0.037 | 2 / 25 = 0.080 |
| review | 0 / 13 = 0.000 | 0 / 36 = 0.000 | 0 / 22 = 0.000 |
| pm | 0 / 29 = 0.000 | 0 / 19 = 0.000 | 0 / 18 = 0.000 |
| decide (too small) | 0 / 8 = 0.000 | 0 / 4 = 0.000 | 0 / 3 = 0.000 |
| boundary steps (too small) | 0 / 8 = 0.000 | 0 / 6 = 0.000 | — |
| all | 14 / 118 = 0.119 | 2 / 193 = 0.010 | 2 / 98 = 0.020 |

The `qa` population's repair rate did not fall against iteration 1: it rose
from 0.000 to 0.080 (2 repairs in 25 turns; 0.037 in the old-build iteration
4). Cause and fix are entry 32: the QA alias's binding to
`opencode/subq-savant-1.4-free` (`bootstrap/run/base.yaml:118-130`) ended
turns with a background shell in flight before writing the verdict, recovered
by the outcome repair ask; the plan's fix task `validate-parity` (with
`invocation-schema`) and the in-window `prompt-migration-delivery` did not
cut it, and no task open at this snapshot covered the residual.

### Waste classes still present after the promotion

Only `structureOutcomeChannel` remains (2 turns, both `qa`). Cause and fix
are entry 32: the QA route ends its turn while a background command is still
running and no outcome is written; the repair ask recovers it, and the
validation command plus migrated QA prompt landed but did not stop the
recurrence, so a follow-up QA binding or prompt fix was still needed at this
snapshot (raised as a concern). The other classes — complete implementer
failure, protocol, containment, infra and incorrect rejection — are 0 after
promotion.
