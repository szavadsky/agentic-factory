# Confirm ten full-suite runs and classify all reds

Verdict: **no clean ten.** Four of ten consecutive full-suite runs went red
and cleared only on the runner's single retry; each of the four left a flake
record, which the gate maps to `CheckResult.flaky`. All four red files are
already in the pre-existing flake population, so the ten runs gained no file; the tests-gate run below then retried a new file, `dispatch-admission`, in the same family. The
reds carry the wave-end-park signature `flake-hunt` named Cause 2; no
containment-breach message was logged in any run, so a containment cause is
consistent with the signature but not proven for these four.

## Method

- Tree: HEAD `b645a22c` (`flake-signal-amend`, `fix-steer-debounce`,
  `fix-containment-mutator`, `harden-merge-first-pm`, `runner-kill-subtree`
  all landed).
- Runner: `bun scripts/run-tests.ts` — 12 workers, 20s per-test timeout, one
  retry of the red files (`scripts/run-tests.ts:52,65,258-301`).
- Per run: `FACTORY_JUNIT_PATH` → merged JUnit, `FACTORY_FLAKE_PATH` → the
  runner's flake record. `src/kernel/gates.ts:193` exports the flake path to a
  gate, `:208` reads it, and `:254` attaches it to `CheckResult.flaky`; a
  non-empty record therefore is the persisted-check flake signal.
- Ten consecutive runs 09:18–09:57Z, back to back on the same tree. Host
  loadavg 19–56 from concurrent factory worktrees (idle baseline 156.7s wall;
  these walls 165–309s), i.e. the ten ran under real host contention.
- Induced-load run 11: 16 verified busy-loop hogs beside the suite
  (`pgrep -c -f flakeconfirm-hog` = 17 with the supervising shell; loadavg 6.0
  at start → 31.8–41.1 during the suite). A 20-loop of `steer-holds.test.ts` ran under
  the same hogs; an earlier 20-loop ran at host load 18–34.
- No `containment:` line in any run log; no orphaned `--test-worker` process
  after the runs.

## Per-run results

| run | wall | exit | `re-running` | flake entries | red file(s) → retry |
|---|---|---|---|---|---|
| 1 | 251s | 0 | 1 file | 1 | `primary-failure-latch` → green |
| 2 | 170s | 0 | 1 file | 1 | `dev-cicd-concern-dispatch` → green |
| 3 | 165s | 0 | — | 0 | — |
| 4 | 292s | 0 | — | 0 | — |
| 5 | 309s | 0 | 2 files | 2 | `dev-cicd-concern-dispatch`, `resume-repair-damaged-task` → green |
| 6 | 262s | 0 | — | 0 | — |
| 7 | 177s | 0 | — | 0 | — |
| 8 | 222s | 0 | — | 0 | — |
| 9 | 218s | 0 | 1 file | 1 | `pm-stall-zero-merge-2` → green |
| 10 | 301s | 0 | — | 0 | — |
| 11 (16 hogs) | 287s | 0 | — | 0 | — |

Clean runs print `2835 pass, 0 fail, 1 skip`; red runs print `2834 pass,
1 fail` (run 5: `2833 pass, 2 fail`) and the retry prints `0 fail`. Merged
JUnit for every run reports `failures=0 errors=0`.

Flake records as persisted (file, test, retry wall, host load):

- run 1: `primary-failure-latch.test.ts` › "makes one primary attempt across N
  turns and stays on fallback", 5.2s, load 31.9
- run 2: `dev-cicd-concern-dispatch.test.ts` › "re-runs the named tests in the
  raising worktree and continues once they pass", 7.6s, load 24.9
- run 5: `dev-cicd-concern-dispatch.test.ts` › same test, 8.6s, load 34.1;
  `resume-repair-damaged-task.test.ts` › "repairs a damaged task file with one
  PM turn and dispatch continues", 8.6s, load 34.1
- run 9: `pm-stall-zero-merge-2.test.ts` › "splits a parked park into one task
  per outcome, each on its kept branch", 2.2s, load 29.6

## Named inputs, per run

All nine inputs pass in the sweep or in the merged report of every one of the
eleven runs (per-file scan of each merged JUnit; none appears in any `re-running`
line):

| input | runs 1–11 |
|---|---|
| `test/kernel/steer-holds.test.ts` | pass |
| `test/kernel/steer-holds-3.test.ts` | pass |
| `test/kernel/scenario8.test.ts` (drain) | pass |
| `test/kernel/boundary-serialize.test.ts` | pass |
| `test/kernel/merge-conflict-steward.test.ts` | pass |
| `test/kernel/steer-routing.test.ts` | pass |
| `test/kernel/store-backends-store-conflict.test.ts` | pass |
| `test/harness/frontmatter-lsp.test.ts` | pass |
| `test/kernel/saga-omp-irc.test.ts` | pass |

The M1b candidates did not reproduce: `frontmatter-lsp` passed 11/11 (no 5s
frame timeout), `saga-omp-irc` and `store-backends-store-conflict` passed
11/11 (the env note's post-retry reds did not recur).

## Loaded run and 20-loop

- Run 11 ran beside 16 verified busy-loop hogs (`pgrep -c -f
  flakeconfirm-hog` = 17 with the supervising shell); loadavg 6.0 baseline →
  31.8–41.1 during the run. It exited 0 in 287.4s wall with `2835 pass, 1 skip,
  0 fail`, no `re-running` line, and no flake record; all nine named inputs
  passed.
- A 20-loop of `steer-holds.test.ts` under the same hogs was 20/20 exit 0,
  each `5 pass, 0 fail`, loadavg 19.0–34.6. An earlier 20-loop at host load
  18–34 was also 20/20 green.
- The forward `steer-holds` tests-gate line did not reproduce: 40/40 loop
  iterations green across both loops, and one induced-load full run was clean
  while four of the ten host-contended runs went red. With n=11 the reds
  correlate with the host-contended runs, not with the induced CPU load alone.

## Tests-gate run

- `gates.sh plugins/software-factory tests` on the same tree: exit 0,
  `2834 pass, 1 skip, 1 fail` in 147.5s, then `tests gate: run red; re-running
  1 failed file(s) once: test/kernel/dispatch-admission.test.ts`; the retry was
  `7 pass, 0 fail` in 3.6s and the gate wall was 151.2s.
- The failure is the same signature: `FakeHarness: no scripted turn for request
  14 (00038-i1-pm-r1: no slug, step "pm")`, sweep 4.7s, test "dispatches the
  unstarted task that unblocks the most dependents first".
- The gate exits 0 on the trusted retry, but the `re-running` line makes the
  flake observable; this manual gate invocation did not export
  `FACTORY_FLAKE_PATH`, so that retry left no flake record (the kernel's own
  gate run does export it, per the method).

## Red classification

| red | runs | observed failure | prior record | class |
|---|---|---|---|---|
| `primary-failure-latch` | 1 | unscripted wave-end pm, request 8 (`00021-i1-pm-r1`); sweep 6.3s | `00262-i3-batch-commit-all-qa-r1` flaky list under load 33–47; `flake-hunt` 1 prior gate-flake | known flake, wave-end park (Cause 2 family) |
| `dev-cicd-concern-dispatch` | 2, 5 | `dev-blocked` parked, expected `merged` (`dev-cicd-concern-dispatch.test.ts:353`); sweep 2.6s / 5.7s | `flake-hunt` sweep C (same assertion) | known flake, wave-end park |
| `resume-repair-damaged-task` | 5 | unscripted wave-end pm, request 11 (`00044-i1-pm-r2`); sweep 10.5s | `00018-i2-flaky-kernel-recovery-implement-r1` retried it green | known flake, wave-end park |
| `pm-stall-zero-merge-2` | 9 | unscripted wave-end pm, request 7 (`00019-i1-pm-r1`); sweep 4.5s | `00045-i2-flaky-kernel-recovery-implement-r2` retried it green | known flake, wave-end park |
| `dispatch-admission` | gate run | unscripted wave-end pm, request 14 (`00038-i1-pm-r1`); sweep 4.7s | no prior flake record (timing data only) | **new**, wave-end park (Cause 2 family) — name as a fix |

Every red is a *wave-end park of a task the test expected to settle*: either
the parked status is the assertion (`dev-blocked`) or the park summons an
unscripted pm turn (`FakeHarness: no scripted turn … step "pm"`), the same
chain `flake-hunt` proved for Cause 2. The ten runs gained no file; the tests-gate run gained `dispatch-admission`, named here as a fix and folded into the M1b park-cause task.

What is not established: the park's recorded cause. No run log contains a
`containment:` cause or the new `settlesToStart` breach diff
(`src/kernel/worktree/containment-repos.ts:254-260`), so these four are not
proven containment parks. The settle check tolerates a drift that clears
within 5×200ms; a park whose drift outlives that window, or a different
mutator, would print no breach line.

## What the landed fixes changed

- `fix-steer-debounce`: no `steer-debounce` red in 11 runs; `flake-hunt` had it
  red in 3 of 4 sweeps and 2 of 19 prior gate records.
- `runner-kill-subtree`: no orphaned worker after any run (`ps` scan), versus
  the 9 lingering workers `flake-hunt` saw after sweep D.
- `fix-containment-mutator`: no breach message in any run; the park family
  still reproduces, so the fix neither proves nor removes these four.
- `flake-signal`: the positive control is the four runs above — each wrote a
  non-empty record, which `gates.ts` turns into `CheckResult.flaky`; the six
  clean runs wrote none. `test/kernel/gate-flaky.test.ts:35,127` covers the
  consumption, including a still-red gate that keeps the recovered file.

## Answer

The full-suite sequence is **not** free of retries: 5 red-then-green runs
across 12 full suites (ten consecutive, one induced-load, one tests gate), 6 red
test cases in 5 files; the four ten-run reds persisted a flake record, and the
tests gate retried a new fifth file. No containment park is
proven. One induced-load run and 40 loaded `steer-holds` iterations were clean;
the four reds came from the ten host-contended runs. The wave-end park family is
alive and is the M1 blocker. The named fix
is the M1b park-cause task: log `cause.kind` and the slug at park creation,
reproduce under the 12-worker sweep, then fix the mutator (or widen the settle
window only if the diff is proven to clear later).
