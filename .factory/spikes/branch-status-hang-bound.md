# Spike: branch-status hang bound

Question: does `plugins/software-factory/test/git/branch-status.test.ts`
get a verdict under a bounded admitted run, separating a real hang from an
unadmitted slot wait? Bound and cause named below.

## Verdict

**Yes — a bounded admitted run gets a verdict, and there is no evidence of a
real (infinite) hang in the test or the code it exercises.** The >240 s
no-verdict probe is explained by aggregation, not by a stuck process:

1. Before bun spawns, the runner waits for a host test slot (default bound
   600 s). Under contention that wait alone can eat an external 240 s kill.
2. Once running, every test burns its full 20 s per-test budget without
   reaching its assertions (below), so one sweep costs ~140 s.
3. The runner re-runs red files once (sweep + retry share one deadline,
   whose focused-run default is `Infinity`), adding a second ~140 s.
   Sweep + retry + slot wait crosses 240 s, so an external abort lands
   before the runner's final report — no verdict is ever recorded.

With the two phases bounded separately (`FACTORY_SLOT_WAIT_SEC=60`,
`FACTORY_SUITE_TIMEOUT_SEC=120`), the same file produced a verdict in
189 s wall: slot acquired (wait announced, bound not expired), then the
120 s suite deadline fired in execution. Exit 1.

## The three bounds that already exist

| Phase | Bound | Where |
|---|---|---|
| Slot admission (before any test spawns) | `FACTORY_SLOT_WAIT_SEC`, default 600 s; on expiry exit 126 naming holders; a wait over 10 s announces `tests gate: waiting for one of N host test slots` on stderr | `scripts/run-tests.ts` (`SLOT_WAIT_SEC`, `SLOT_WAIT_ANNOUNCE_MS`, `acquireTestSlot` in `src/core/test-slots.ts`, default 2 slots) |
| Per-test execution | `--timeout=20000` ms passed to `bun test` | `scripts/run-tests-run.ts` (`TEST_TIMEOUT_MS`) |
| Suite execution | `FACTORY_SUITE_TIMEOUT_SEC`, default 600 s **only for `--suite` runs**; a focused run defaults to `Infinity` unless the env var is set | `scripts/run-tests.ts` (`suiteTimeoutSec`); a red sweep also re-runs its red files once, sharing the same deadline |

A git spawn inside the test has no bound of its own: `git()` in
`src/core/git/exec.ts` passes `timeoutSec: opts?.timeoutSec`, and no caller
in this test sets it, so `runProcess` (`src/core/proc.ts`, `armTimeout`)
arms no timer. The only thing that stops a stuck `git()` await is bun's
per-test timeout, which does not abort the awaited promise — the child
survives as a dangling process (bun prints `killed 1 dangling process`),
keeps the tmp repo locked, and rejects later as an unhandled error.

Note on quarantine: the file is listed in `config/test-quarantine.json`
(owner `fast-suite-recensus`, "6/8 tests red in the 2026-12-15
measurement"), so suite and unfocused runs omit it; a focused run naming
the file is admitted and executed (`quarantineApplies` in
`scripts/run-tests.ts` is false when files are selected).

## Evidence

Host state at probe time: both test slots were held by other runs
(slot claim pids churned during the probe), i.e. the host was under gate
load throughout. The admitted run below also overlapped the direct run's
tail, adding load of its own — treat latencies as loaded-host figures, not
idle figures, and do not read product causality into them.

### Direct bounded run (no admission — execution only)

`cd plugins/software-factory && timeout 180 bun test
test/git/branch-status.test.ts --timeout=20000`
(outer bound 180 s, not hit).

- **Verdict: exit 1, wall 150 s (bun 144.04 s): 0 pass, 1 skip, 7 fail,
  6 errors.** The spawn-count test is `skipIf(win32)`.
- All seven runnable tests consumed the full 20 s per-test timeout
  (`maps an unborn head…` reported 23880 ms) and failed at their budget
  before reaching assertions — no assertion failure is proved either way.
  Even `is undefined outside a repository`, whose body is one
  `branchStatus` spawn (plus the identity probe), timed out.
- Every test shows the cascade: `this test timed out after 20000ms`, then
  `afterEach` `fs.rmSync` fails `EBUSY: resource busy or locked, rm
  '...\Temp\branch-status-…'` (the surviving git child still holds the tmp
  repo), bun prints `killed 1 dangling process`, and the orphaned
  `git init -b main` (`test/git/branch-status.test.ts:20`, via
  `src/core/git/exec.ts:167`) rejects afterwards as an unhandled error
  between tests. Leftover `branch-status-*` tmp dirs remained on disk.

### Bounded admitted run (runner — admission + execution separated)

`FACTORY_SLOT_WAIT_SEC=60 FACTORY_SUITE_TIMEOUT_SEC=120 timeout 200 bun
scripts/run-tests.ts test/git/branch-status.test.ts`
(outer bound 200 s, not hit).

- **Verdict: exit 1, total wall 189 s.** Runner wall 154.9 s
  (`focused; slowest: test/git/branch-status.test.ts 142.4s`); the
  ~34 s difference is runner startup plus the slot wait [INFERENCE from
  the two wall figures].
- Admission phase: `tests gate: waiting for one of 2 host test slots`
  announced (wait exceeded the 10 s announce threshold), then a slot was
  acquired within the 60 s bound — bun spawned (`10x PARALLEL`), so this
  phase neither expired (no exit 126) nor hung.
- Execution phase: `tests gate: suite deadline 120s exceeded`, slowest
  finished file `test/git/branch-status.test.ts 142.4s`. The same
  per-test timeout / EBUSY / dangling-process cascade as the direct run;
  six tests are named as failed in the final report before the deadline
  stopped the run. No pass/fail-by-assertion verdict for this file exists
  under this load — the deadline verdict replaces it.

## Cause and limits

Cause, in order of contribution at probe time:

1. **Per-spawn latency under host load × serial spawns.** Each test seeds
   a repo and compares against `oldReads`: `repo()` alone is ~6 spawns
   (init with the one-off identity probe, config ×2, add, commit), plus
   the operations under test and 3–4 comparison reads — roughly 10–14
   serial git spawns per test, each through `runProcess`. The sibling entries
   `test/git-exec.test.ts` (:160) and `test/git-identity-probe.test.ts` (:165)
   in `config/test-quarantine.json` are the source of the ~1.3 s/spawn idle /
   ~10 s/spawn loaded figures on this host; branch-status's own entry
   (:169-172) in the same file records only "fails on Windows under gate load:
   6/8 tests red in the 2026-12-15 measurement". At loaded latency a single
   test cannot fit the 20 s budget, and even a two-spawn test missed it.
2. **Unbounded `git()` awaits.** Because the test never passes
   `timeoutSec`, bun's per-test timeout strands the awaited spawn: the
   orphan locks the tmp repo (`EBUSY` in `afterEach`), leaks an unhandled
   `GitError`, and leaves tmp dirs. This turns a slow test into a noisy,
   state-poisoning one, but every spawn did terminate — nothing hung
   indefinitely.
3. **Runner aggregation across the external kill.** Focused runs default
   to `Infinity` suite deadline, and a red sweep is retried once, so
   slot wait (≤600 s default) + sweep (~140 s at 7×20 s) + retry (~140 s)
   exceeds a 240 s external abort that lands before any report.

Limit on further gain: the binding constraint is host spawn latency under
load, not the test's logic. Raising bounds buys a verdict (as above) but
not a pass; above ~2 s/spawn average this file's tests cannot meet a 20 s
budget with ~10 serial spawns each. Any repair must either cut spawns per
test (e.g. seed once and share), raise this file's per-test budget, run it
admitted when the slots are free, or bound the `git()` awaits so a timeout
kills the child instead of stranding it. Choosing among those — and
whether the assertions pass once a test can finish — is a repair task for
the quarantine owner (`fast-suite-recensus`); this spike only establishes
the verdict path. Per the milestone limit, no load/product causality is
claimed from these loaded probes: compare against `fast-suite-recensus`
before acting.

## Bound to use for a verdict

Separate the phases and bound each, e.g.:

```
FACTORY_SLOT_WAIT_SEC=60 FACTORY_SUITE_TIMEOUT_SEC=120 \
  bun scripts/run-tests.ts test/git/branch-status.test.ts
```

Observed cost of that bound under load: 189 s, exit 1, with the failing
phase named (`waiting for one of 2 host test slots` → acquired, vs
`suite deadline 120s exceeded`). Never probe this file focused without
`FACTORY_SUITE_TIMEOUT_SEC` set — the focused default is unbounded.
