# Repair exit proof: wave-end park family under contention

Verdict: PASS — ten contended full suites ran with no family red and no
family entry in `CheckResult.flaky`. Eight measured runs were clean
(2856 pass, 0 fail, no flake record); two cleared on the bounded retry
(trusted green) with three non-family flake entries. The two family files
with no direct reproduction so far, `resume-repair-damaged-task` (1 test)
and `pm-stall-zero-merge-2` (4 tests), passed 10/10 with zero failures.

## Bar

Ten full suites under the load method with no family red and no family entry
in `CheckResult.flaky`, after `containment-reads-locked` lands. Family:
`primary-failure-latch`, `dev-cicd-concern-dispatch`,
`resume-repair-damaged-task`, `pm-stall-zero-merge-2`, `dispatch-admission`.
A family red or a family `CheckResult.flaky` entry fails the proof. Any other
red or flaky entry is listed with file, cause class and evidence as input for
normal builds, not a blocker of this proof.

## Method

- Tree: HEAD `bea2fea7` (`factory: merge containment-reads-locked`), unchanged
  for all rounds; the run logs live outside git at `/tmp/exitproof/`.
- Runner: `bun scripts/run-tests.ts` from `plugins/software-factory`,
  `--parallel=12` (default `WORKERS = min(12, cpus)`; host has 20 CPUs, 19 GB
  RAM). One retry of red files, as in `flake-confirm-all-reds`.
- Load method: two full suites of the same tree running concurrently with the
  measured one, `--parallel=12` each; loads started first, measured starts
  while both ramp. 30 full suites total across 10 rounds.
- Measured run exports `FACTORY_JUNIT_PATH` (merged JUnit) and
  `FACTORY_FLAKE_PATH` (runner flake record). The kernel exports the same
  variable (`src/kernel/gates.ts:193`), reads it (`:208`) and attaches it to
  `CheckResult.flaky` (`:254`), so a non-empty record is the persisted-check
  flake signal. Loads write to their own temp dirs.
- Per round: wall, loadavg (measured-start → measured-end, peak sampled every
  10s during the measured run), measured exit, `re-running` lines, flake
  record, merged-JUnit failures; load-suite exits recorded, not gated.
- Family check per round: per-file scan of the merged JUnit for the five
  family files (tests/assertions/failures), plus a sweep of every `re-running`
  line and every `(fail)` line in all 30 suite logs.

## Per-run results

| run | wall | load (start→end, peak) | exit | `re-running` | flake entries | red file(s) → retry |
|---|---|---|---|---|---|---|
| 1 | 453s | 3.6→71.1, peak 79.4 | 0 | — | 0 | — (2856 pass, 0 fail, 1 skip) |
| 2 | 459s | 36.8→62.3, peak 74.0 | 0 | — | 0 | — (2856 pass, 0 fail, 1 skip) |
| 3 | 479s | 21.5→61.7, peak 70.7 | 0 | — | 0 | — (2856 pass, 0 fail, 1 skip) |
| 4 | 416s | 23.7→62.0, peak 73.8 | 0 | — | 0 | — (2856 pass, 0 fail, 1 skip) |
| 5 | 415s | 25.1→65.7, peak 77.3 | 0 | — | 0 | — (2856 pass, 0 fail, 1 skip) |
| 6 | 447s | 29.1→61.2, peak 71.1 | 0 | — | 0 | — (2856 pass, 0 fail, 1 skip) |
| 7 | 487s | 40.5→55.8, peak 73.0 | 0 | 2 files | 2 | frontmatter-lsp, intent-change → green (sweep 2854/2, retry 30/0) |
| 8 | 428s | 9.7→60.3, peak 74.0 | 0 | 1 file | 1 | scenario8 → green (sweep 2855/1, retry 2/0) |
| 9 | 413s | 29.5→59.6, peak 70.7 | 0 | — | 0 | — (2856 pass, 0 fail, 1 skip) |
| 10 | 408s | 27.6→61.8, peak 73.6 | 0 | — | 0 | — (2856 pass, 0 fail, 1 skip) |

Every measured run exited 0; every merged JUnit reports
`tests=2857 failures=0 skipped=1`. Load and wall are reported, not gated.
All 20 load suites exited 0.

## Family files with no direct reproduction

- `resume-repair-damaged-task` (1 test, 18 assertions): failures=0 in all ten
  merged JUnits; never in any `re-running` line. No park, no flake entry.
- `pm-stall-zero-merge-2` (4 tests, 21 assertions): failures=0 in all ten
  merged JUnits; never in any `re-running` line. No park, no flake entry.
- The other three family files likewise: `primary-failure-latch` (4 tests),
  `dev-cicd-concern-dispatch` (8 tests), `dispatch-admission` (7 tests) —
  failures=0 in all ten merged JUnits, never retried. Across all 30 suite
  logs, 9 `re-running` lines name 5 files, none family; the only 3 `(fail)`
  lines in measured logs are the non-family cases below.

## Other reds / flaky entries

Measured-run reds (trusted green after the bounded retry; flake entries
visible, none family — input for normal builds):

| run | file | test | observed failure | cause class |
|---|---|---|---|---|
| 7 | test/harness/frontmatter-lsp.test.ts | answers initialize and publishes diagnostics on open and change | timed out waiting for LSP frame [5.12s sweep]; retry green | non-family: 5s LSP frame budget exceeded under contention (peak 73.0). Same timeout red-hit both load suites this round (5.03s, 5.04s) and round-1 load1 (5.06s). `flake-confirm-all-reds` had this file 11/11 green at lower peaks (19–56); it reds at peaks 70+. |
| 7 | test/kernel/intent-change.test.ts | does not blame a concurrent task turn for the intent edit | FakeHarness: no scripted turn for request 7 (00015-i1-pm-r1: no slug, step "pm") [4.99s sweep]; retry green | non-family file, wave-end-park signature (unscripted pm summons). No park/containment cause line in log; cause unproven — the task Unknown bucket (`steer`/`turn-failures` class), fix in normal builds. |
| 8 | test/kernel/scenario8.test.ts | drains on the iteration wall limit before dispatching anything | Expected "drained", Received "infra" [1.15s sweep]; retry green | non-family: wall-limit drain test took an infra stop under contention (peak 74.0); no cause line in log. Same file red-hit round-6 load1 and round-10 load2 with the same shape. |

Load-suite-only retries (context, not measured, not gated):

- Round 1 load1: `test/harness/frontmatter-lsp.test.ts` → green (LSP frame
  timeout 5.06s; same cause as the round-7 measured entry).
- Round 2 load2: `test/kernel/saga-e2e.test.ts` → green (infra stop,
  unscripted implement turn for beta.build request 8 — same shape as the
  `park-cause-repro` negative result, which classed it as a different shape
  from the family).
- Round 6 load1: `test/kernel/scenario8.test.ts` → green (expected "drained",
  got "infra"; same shape as the round-8 measured entry).
- Round 7 load1 + load2: `test/harness/frontmatter-lsp.test.ts` → green (LSP
  frame timeouts 5.03s, 5.04s; all three round-7 suites hit it).
- Round 8 load1: `test/kernel/turn-failures-bounds.test.ts` → green (expected
  "drained", got "infra" — same wall-limit-drain shape as scenario8; the
  `turn-failures` file the task Unknown names).
- Round 10 load2: `test/kernel/scenario8.test.ts` → green (expected "drained",
  got "infra" [1.34s]).

## Answer

Yes: ten full suites under the load method ran with no family red and no
family entry in `CheckResult.flaky` after `containment-reads-locked` landed
(exit 0 all ten; flake records empty in eight runs, non-family-only in two).
`resume-repair-damaged-task` and `pm-stall-zero-merge-2` passed every run —
their direct proof under contention. The wave-end park family stays gone.
Three measured-run reds in three non-family files (LSP frame budget,
unscripted-pm signature in a steer test, wall-limit drain infra stops) plus
six load-suite retries are listed above with cause classes for normal builds.
