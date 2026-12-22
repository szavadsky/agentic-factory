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

## 15. `state-steering` gate budget below loaded suite wall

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

## 16. Named timing-sensitive test budgets audit and repair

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
      test` with all 20 expects executed). Empirically verified on Bun 1.4.5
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

## 17. Nested gate without semaphore inherits enclosing `FACTORY_GATE_CPUS`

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

## 18. Loaded `agent-flow` and `merge-landing` outrun suite and test bounds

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
