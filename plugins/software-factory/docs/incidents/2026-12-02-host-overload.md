# 2026-12-02 host-overload incident (debloat i2)

Goal `debloat`, iteration 2. Pin `dcb4e958f093a0ec4c673a2f8c76ae3244208057`
(`operator/pre-restart/live-procs.txt` command line; every record
`started.yaml` in 00081–00112 carries the same `base`). Launch
`20261202T174334173Z-62722a`, pid 2326909
(`sessions/debloat/20261202T174334173Z-62722a/launch.yaml`).

## Symptoms

Host unusable under full-width runs (owner-observed): **load 122 on 20
cores, RAM 16/19 Gi, swap 4/5 Gi** — roughly 6× oversubscribed, with swap
nearly full. Kernel-gate load readings recorded while the incident ran
corroborate saturation independent of the owner's reading: `00099` gates
record host load up to **58.59**, `00103` up to **138.53**
(`end.yaml` `details.load` spans; `gate-load.ts` samples host load per
gate). Load above the core count is live overload, not a stall.

## Timeline (records win over the plan's scout reading)

| Time (UTC, 2026-12-02) | Event | Source |
|---|---|---|
| 17:43:34 | Debloat i2 launch, pid 2326909 | `sessions/debloat/20261202T174334173Z-62722a/launch.yaml` |
| 18:36:09 | i2 wave opens: 7 implement turns start within 0.15 s (`00081`–`00088`) | `started.yaml` `startedAt` |
| 18:40:31–18:57:35 | First commit/checks/gate churn (`00089`–`00103`); gate load climbs 25.21 → 138.53 | `end.yaml` of `00090`–`00103` |
| 19:09:15–19:14:14 | Last checks gates start (`00106`, `00110`, `00112`) | `started.yaml` |
| 20:14:45 | Infra-crash sweep stamps every unfinished record `stop: {kind: infra, cause: crash}`; launch dead | `end.yaml` of `00081`, `00085`–`00087`, `00106`, `00108`, `00110`, `00112` |

`plan.md`'s "crash ~19:12Z" is the last *work* timestamp (last commit
`00111` at 19:12:39Z, last checks record opened 19:14:14Z); the records'
crash stamp reads **20:14:45Z**. The records win.

## Open records at the crash

22 of the 32 records `00081`–`00112` have no `outcome.yaml` (closed:
`00082`–`00084`, `00088`, `00091`, `00094`, `00097`, `00101`, `00104`,
`00108`). By end state:

- **Crashed mid-turn** (`infra/crash`, ended 20:14:45Z): `00081` (test-extract-pm-derive implement), `00085` (test-extract-misc implement), `00086` (prompt-shared-fragments implement), `00087` (prompt-cut-restatements implement), `00106` (prompt-self-improve checks, opened 19:09:15Z), `00110` (test-extract-agent-runtime checks), `00112` (test-merge-split-small checks).
- **Note (closed, not counted above)**: `00108`'s review outcome landed, but its `end.yaml` carries the same `infra/crash` stamp (ended 20:14:45Z).
- **Script steps finished `ok: true`, no agent outcome yet**: `00089`, `00092`, `00095`, `00098`, `00099`, `00102`, `00103`, `00105`, `00107`, `00109`, `00111` (commits and the all-pass checks `00099`, `00103`).
- **Gate churn, red on lint**: `00090`, `00093`, `00096` — tests pass (replay), lint fails; each round re-ran the full gate, multiplying suite invocations.
- **Aborted start**: `00100` resume-fallback, `ok: false`, `cause: resume` ("harness claude-code is not portable to omp… starts de novo").

## Evidence: live overload, not zombies

1. **Kernel gates never exceeded their ceiling.** `runningGates`
   start/end spans across every completed checks record stay within
   `tests-gate` max 2: `00090` 1/1, `00093` 1/1, `00096` 1→2, `00099`
   2→1, `00103` 1/1 (`end.yaml` `details.runningGates`).
2. **Every completed tests gate was a turbo replay.** All five checks
   records' tests-gate output shows `Cached: 1 cached, 1 total` and
   `FULL TURBO` at 145/282/203/682/957 ms (`00090`, `00093`, `00096`,
   `00099`, `00103`). No kernel-run tests gate executed a single test
   during the incident; the full-run lines inside those outputs are
   replayed logs (`1957 tests ... [52.95s]`, byte-identical across
   `00090`/`00093`/`00096`).
3. **Agent-run suites each ran 12 workers.** Replayed gate lines name
   `--parallel=12` for both suites (fast: `00090`, `00093`, `00096`,
   `00103`; orchestration: `00099`). The mechanism:
   `scripts/run-tests.ts` sets
   `WORKERS = min(12, FACTORY_GATE_CPUS ?? os.cpus().length)`, so any
   suite run without the gate's exported budget on this 20-core host
   runs 12 workers. **Caveat (per the plan): the turbo key hashes only
   the suite** — `scripts/run-tests-cached.ts` hashes suite files and
   shared inputs with `env: ["FACTORY_SUITE"]` and no worker-count
   input — **so a replayed `--parallel=N` line does not show the
   worker count actually used** for the replay; the true worker count
   of agent-run suites at crash time is not recoverable from the
   records.
4. **Concurrent agent turns.** Seven implement turns launched at
   18:36:09Z, and the session dir holds 11 `omp` sessions
   (`sessions/debloat/20261202T174334173Z-62722a/omp/sessions/`, from
   `2026-12-02T17-45-28` through `2026-12-02T19-10-04`) plus 8 acpx
   transcripts. The owner's live count was **33 agent-turn processes**
   (intent `AntizombieIncidentReport`); the preserved
   `operator/pre-restart/live-procs.txt` keeps only the factory process
   line, so 33 is the owner's figure, not independently countable from
   the preserved artifacts.
5. **Owner's "8 parallel gate runs" vs. the records.** The records show
   at most 2 kernel gates at once (`runningGates` ≤ 2) and test gates
   that were all replays. The ~6–8 "gate runs" the owner saw from the
   host were agent-invoked suite runs
   (`run-tests-cached.ts --suite fast|orchestration|state-and-integration`,
   `bun test`) launched inside agent turns — invisible to kernel
   semaphore accounting (see root cause). Kernel and owner were each
   counting different things; both readings are true.

Load math: 5–8 concurrent agent suites × 12 workers ≈ 60–96
`bun test` workers plus the kernel's own gates on 20 cores, each worker
holding a test repo in tmp — load 122 with swap at 4/5 Gi.

Zombies are excluded: the overload came from *live* runnable processes
(full test execution, gates recording climbing load), not from dead
unreaped children; the crash killed the launch (records end
`infra/crash`), it did not leave a zombie population accumulating as
the cause.

## Root cause

The semaphore and the CPU budget **scope ends at kernel gates**:

- `runDeclaredGate` (`src/kernel/gates.ts`) acquires only the gate's
  declared semaphores, and only in the kernel gate path. Semaphore
  names are global, but the *acquisition* happens per kernel-spawned
  gate.
- `gateCpusEnv` (`src/kernel/gates-cpus.ts`) derives
  `FACTORY_GATE_CPUS = floor(cpus / max held semaphore)`, exported
  only to that gate's command. A gate holding no semaphore exports
  nothing (runner keeps the host default).
- Agent turns that invoke `run-tests-cached.ts` or `bun test` directly
  acquire no semaphore and inherit no budget env, so
  `scripts/run-tests.ts` falls back to 12 workers, and N concurrent
  turns fan to N × 12 workers with no host-wide bound. Tightening the
  kernel semaphore cannot fix this: the overload path never passes
  through it.

## Prevention measures (each cause → the `plan.md` slug that removes it)

| # | Cause | Removing slug (`plan.md`) | What it bounds |
|---|---|---|---|
| C1 | Concurrent test runs (agent-run, gate-run, operator-run, concurrent launches) share no budget; each takes 12 workers | `host-test-slots` (M3; reqs `AntizombiePrevention`, `MultiOS`) | Host-wide, cross-process slot pool in the test runner: at most `slots` full runs at once, each at most `floor(cpus / slots)` workers; `FACTORY_GATE_CPUS` can lower, never raise, the cap; replays take no slot |
| C2 | Launch runs at operator priority, so full-width runs starve the operator's shell | `child-priority` (M3) | One lowered scheduling priority at launch start, inherited by every turn, gate and test spawn |
| C3 | Strays are reaped after a gate only on timeout; a normal-exit gate leaves children behind | `seam-reap-rule` (M2; reqs `ProcessSeamCleanup`) | One stray rule at every process seam, applied after *every* gate run: unread re-grouped descendants reaped, concurrent live seams protected by ancestry |
| C4 | Nothing reaps after a harness turn; turn leftovers accumulate in the worktree across turns | `turn-seam-reap` (M2; reqs `ProcessSeamCleanup`) | Same reaping hooked at the harness-process layer for every turn kind, before any settle containment check |
| C5 | A killed/crashed launch leaves its process groups running; the stale-lock takeover closes records but kills nothing | `launch-ledger-reap` (M2; reqs `ProcessSeamCleanup`, `AntizombiePrevention`, `MultiOS`) | Per-launch ledger of `{pgid, startTime}` groups; next launch reaps matching live entries (pid + start time, reused pids untouched), then a `reapSeamStrays` backstop over this goal's own dirs |
| C6 | Seam membership by worktree/cwd misses strays that `cd` or `setsid` away | `seam-env-identity` (M4) | Every gate and harness-turn child starts with `FACTORY_SEAM=<launchId>:<seamId>` (`src/core/seam-marker.ts`), inherited by descendants wherever they go; reaping matches on the marker. **Bound: the marker rides the environment, so a process that scrubs it (`env -i`, or any exec with a cleared env) escapes the marker and is never a reap target** (`src/core/seam-processes.ts`) |
| C7 | Raw `bun test` (no `scripts/run-tests.ts`) bypassed host test slots, so C1 still held for agent-typed runs | `raw-run-admission` (M4) | The test preload (`test/setup/clean-env.ts`) acquires a host test slot for a raw `bun test`, workers of one invocation sharing one claim (`shareClaim`); runs under `scripts/run-tests.ts` (`FACTORY_TEST_SLOT_RUNNER`) or inside a held slot (`FACTORY_TEST_SLOT_HELD`) skip admission |

This report is M1 (`incident-report`, noqa); the measures above are
M2–M4 and land independently. `launch-ledger-reap`'s
`processStartTime` is also built on by `host-test-slots` for stale-slot
detection.

## Evidence roots (all outside the goal checkout)

- Records: `.records/debloat/` — `00081`–`00112` (`started.yaml`,
  `end.yaml`, `outcome.yaml`); run log at
  `.records/debloat/logs/run-20261202T174334173Z-62722a.log` (2 lines:
  preflight + the 18:52:28Z harness-portability follow-up).
- Operator snapshot: `operator/pre-restart/` — `debloat-i2.log`,
  `live-procs.txt` (factory process line only; pin `dcb4e958…`).
- Sessions: `sessions/debloat/20261202T174334173Z-62722a/` —
  `launch.yaml`, `omp/sessions/` (11 sessions), `acpx/*/transcripts/`
  (8 transcripts).
