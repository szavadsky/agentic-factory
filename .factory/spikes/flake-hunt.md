# Flake hunt: real flake population across repeated full-suite runs

Verdict: two live root causes at HEAD over four full-suite sweeps (2772 tests /
469 files each). (1) `steer-debounce`'s 4s wall-clock window vs load-slowed
sequential turns — red in 3 of 4 sweeps, both as an assertion on the drop spread
and as a real debounce split. (2) Spurious containment-breach parks under
load/parallelism — one implement turn failed with `containment: files changed
outside the worktree in <goalCheckout>` although the turn wrote only inside its
worktree; the park then summons a stall PM turn that five tests never scripted
(`FakeHarness: no scripted turn ... step "pm"`), or flips an expected status to
`parked`. The pre-bump 5s-timeout family, the 300s gate timeouts and worker
crashes did not reproduce. Branch-only `status-json-fresh-resume` excluded per
plan decision.

## Runs (base `ebfe32b431`, runner `scripts/run-tests.ts`, 20s default timeout)

`flake-signal` has not landed: red→green retries exit 0 with no record (proven
below), so the signal is the `re-running N failed file(s)` console lines plus
JUnit diffs. Logs/JUnit kept at `/tmp/flakehunt/` (outside git).

| sweep | shape | wall | exit | red files (sweep → retry) |
|---|---|---|---|---|
| A | `run-tests`, `--parallel=12`, host load ~23 | 428.5s | 0 | `steer-debounce` → green |
| B | `run-tests`, `FACTORY_GATE_CPUS=4` | 481.2s | 0 | `resume-boundary` → green |
| C | direct `bun test --parallel=20`, no retry | 290.2s | 1 | `dev-cicd-concern-dispatch`, `steer-debounce`, `intent-change` (no retry) |
| D | `run-tests`, `--parallel=12`, +16 busy-loop hogs | 544.8s | 1 | `steer-debounce`, `dispatch-pass-signals` → both still red |

All walls < the 900s gate timeout. No worker crash at any parallelism (6–20).
Focused confirmations (all green in isolation): `dispatch-pass-signals` 4/5
iterations (1 hit, see below), `intent-change` + `primary-failure-latch` +
`dev-cicd-concern-dispatch` 14/14, `resume-boundary` 2/2.

Retry masking proven: sweep A's merged JUnit reports `failures="0"` suite-wide
with `steer-debounce` green (the 7.6s retry run); only the console
`re-running 1 failed file(s)` line records the sweep red. Same for B.

## Population at HEAD

### Cause 1 — debounce window vs slow turns (test-side timing)

| test | rate | evidence |
|---|---|---|
| `steer-debounce` › claims three steers across three dispatch passes as one PM turn (`test/kernel/steer-debounce.test.ts:69`) | red in 3/4 sweeps (A 7481ms, D 5253 + retry 6728 vs the 4000ms bound at :142; C split batches) + 2/19 prior gate-flakes (4887, 6476) | A/B/C/D logs; `02270-*`, `02509-*` gate-flake records |

Two manifestations, one mechanism: three sequential implement turns drop steers
(`droppedAt`, wall clock) and the test requires the spread < `DEBOUNCE_MS=4000`
(:142) while the product debounces on the same 4s. Under load the drops span
5–7.5s: usually the spread assert alone fails (the sliding window still batches
all three into one PM turn), but at `--parallel=20` (sweep C) the window expired
between drops and the first PM turn fired with alpha only (`steerTurnPm`
handler at :56: expected prompt to contain `Keep beta unmerged`). Test
byte-identical between flake tree `1e0cee4a` and HEAD.
Proposed fix (one M1b task, test seam): stop timing the test bed — drop the
spread assertion and/or raise `DEBOUNCE_MS` far above loaded turn latency
(observed spans to 7.5s; the test budget is 60s) while keeping the behavioral
asserts (exactly one PM turn, prompt contains all three steers).

### Cause 2 — spurious containment-breach park under load (kernel-side, load-sensitive)

Proven chain (instrumented repro of `dispatch-pass-signals`, `/tmp/flakehunt/repro-dps.ts`,
hit 1/7 iters under load; identical signature in D sweep+retry and the focused
loop's iter 3/5):

1. `probe` implement turn ends `ok=false`, cause `containment: files changed
   outside the worktree in <goalCheckout>` (`integrationBreaches`,
   `src/kernel/worktree/containment-repos.ts:253`). The turn wrote only
   `probe.txt` + `.factory/spikes/probe.md` inside its own worktree; the
   *goal checkout's* `git status` differed between the turn-start snapshot and
   settle. The turn caused nothing outside its worktree: false positive.
2. Script `park probe` → script `steward` → wave-end stall stage sees undecided
   parked `[probe]` → stall PM turn (`dispatch-end.ts:120-130`).
3. Tests that never script `pm` (background fallbacks in
   `test/kernel/fake-defaults.ts:102-114` cover plancheck/qa/digest/infra/scout,
   not pm/steward/architect/intent) throw
   `FakeHarness: no scripted turn for request N (... step "pm")`.

| test | rate | how the park surfaces |
|---|---|---|
| `dispatch-pass-signals` › counts only implement, QA and review turns … (`dispatch-pass-signals.test.ts:214`) | D sweep + focused 1/5; instrumented hit | unscripted pm request 5 (`00012-i1-pm-r1` every time) |
| `dispatch-pass-signals` › reports allReadyHeld … (`:378`) | D retry | unscripted pm request 5, same record id |
| `intent-change steer` › does not blame a concurrent task turn … (`intent-change.test.ts:471`) | C only | unscripted pm request 7 |
| `resume-boundary` › variant B … (`resume-boundary.test.ts:154`) | B sweep only | pm turn whose prompt lacks `stalled parks: \`none\`` fails the conditional pm script (`:258-264`) → throw at request 12; launch exit 1 vs expected 3 — i.e. a park existed where the test asserts none |
| `primary-failure-latch` › latches a failing primary effort … (`primary-failure-latch.test.ts:359`) | 0/4 sweeps; 1 prior gate-flake (`02635-*`) | unscripted pm request 5 in a steers-free, concerns-free dispatch; test + dispatch/stall/chain sources byte-identical between flake tree `1d751b12` and HEAD |
| `dev-cicd-concern-dispatch` › keeps development blocked … (`dev-cicd-concern-dispatch.test.ts:97`) | C only | `dev-blocked` status `parked`, expected `merged` (`:187`) — the park itself as the symptom (catch-all harness absorbed any pm turn) |

Cause class: load-sensitive kernel ordering/timing — a goal-checkout status
drift between containment snapshot and settle that only manifests under
parallel/load pressure (5 of 6 cases surfaced at `--parallel` ≥ 12 or under
induced load; B's single hit at `--parallel=4` ran on a loaded host).
What exactly mutates the checkout is NOT established (fix-task scope; not
invented here). Leading candidates: a deferred checkout sync landing
mid-turn, `recordOutsideChanges` self-write timing, `git status` sensitivity
under concurrent-repo load.
Proposed fix (one M1b task, kernel containment seam): (1) reproduce with the
ready loops (`bun test test/kernel/dispatch-pass-signals.test.ts` ≈1/5 under
load; full `--parallel=20` sweep hit two park symptoms in one run);
(2) temporarily log the status-entries diff in `integrationBreaches` to name
the drifting paths; (3) fix the mutator or harden the check (re-read/settle,
exempt store-owned churn, snapshot after sync). Do NOT fix test-side with a
pm catch-all: the park is real product misbehavior (a good turn parked), not
a test artifact. Exit signal for the milestone: N consecutive full runs
(N≈10 at these rates: the rarest observed symptom is ~1/4 sweeps), one under
load, with no `re-running` line and no `park` with a containment cause on a
turn that wrote in-worktree only.

## Killed by prior fixes (did not reproduce in 4/4 sweeps)

- 5s-timeout family (11/19 prior records: `validate-cmd` debtClosed ×7 and
  renders, `outcome-rescue-turn` ×2, `schema-validation` + `plan-bullet-edit`
  cluster): old 5s runner default vs 3–5s spawn-heavy tests. At HEAD the
  validate/schema paths run in-process (`test/helpers/validate.ts`,
  `schemaCheck`), per-test budgets are 30–60s, runner default 20s
  (`5ecdb387`). Sweep verdict: none of these files failed once.
- Gate-level 300s timeouts, JUnit missing (6 records): suite wall vs the old
  300s gate ceiling. At HEAD `timeoutSec: 900` + `tests-gate` semaphore.
  Sweep walls 290–545s, all green-or-flake (never timeouts).
- Worker crashes ×12 (`01389-*`): not reproduced at parallel 4–20; OOM/tmpfs
  theory unconfirmed, no evidence either way.
- `turn-failures` wall-bound drain (`00905-*`): now deterministic
  (`iterationWallMs` rounds to 0).

## Static survey (negative results)

- Ports: only ephemeral `listen(0)` + string fixtures — no fixed-port surface.
- Tmp: all `mkdtemp`-unique; `TMPDIR/TMP/TEMP` mutations restore in `finally`;
  worktree roots embed the unique repo basename (`config/paths.ts:174`) —
  no cross-test collision found.
- Other wall-clock bound asserts: `agent-live-outcome-settle` (< 5000ms over
  a ~550ms settle, ~4.4s margin — watchlist, never observed red) and
  `turn-failures-bounds` (< grace+30s, generous). No `chdir`, package-root
  writes, or unrestored env.
- `primary-failure-latch`'s exact park site unlogged (single prior occurrence,
  no repro in 4 sweeps + 1 focused run): filed under Cause 2 by signature;
  the M1b task confirms via the same instrumentation.

## Secondary finding: orphaned sweep workers (runner robustness)

After sweep D completed (wall line printed, exit 1), the sweep's main `bun
test` had closed stdio while 9 `--test-worker` processes kept running at ~40%
CPU each until killed manually. `run-tests.ts` resolves `runBun` on the
child's `close` event (stdio pipes) rather than full process exit, so
lingering workers contend with the retry run and later gates. Proposed fix
(small, runner seam, can ride any M1b task): await `exit`, or explicitly
kill the subtree on `close`.

## Method note

- No `flake-signal` record exists at this base; the sweep logs'
  `re-running` lines are the only red→green evidence besides JUnit diffs.
- Unclassified remainders: the checkout mutator behind Cause 2, and
  `primary-failure-latch`'s exact park site — both named above with repro
  paths; no cause invented for either.
