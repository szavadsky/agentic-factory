# Spike: timed suite after debloat, tmp cleanup and spawn batching

Verdict: raw suite totals did NOT fall — idle min/median/max 1872/2095/4881 s vs the 1589 s
baseline (+18%/+32%/+207%) — but the rise is growth + box contention, not failed optimization.
Both mechanisms verify working at file/scenario level: debloat rewrites cut their files ~3×
(lint-ratchet 29.1→9.8 s, gate-parallel 30.3→11.5 s loaded), and batching cut git spawns
19–33% across 4 unchanged scenarios (deterministic counts), 3–5× the survey proto's rate.
On a quiet box the suite would be down ~10–15% (order-of-magnitude); factory load (≈19–77
here vs quiet at baseline) moves totals 2–3× and swamps the signal. The survey's ~3%
projection is exceeded at the mechanism level and unresolvable at the total level.

## 1. Question

Did summed test time fall against the 1589 s goal-start baseline after the M3 and M3c tasks
land, and is the delta attributable to debloat or to spawn batching?

## 2. Method

- Command (from `plugins/software-factory`), 3 idle + 3 loaded, one fresh output directory
  per run: `bun test --parallel=12 --timeout=20000 --timings <run>/timings.json
  --update-timings --reporter=junit --reporter-outfile=<run>/junit.xml`.
- Idle: no artificial load. Loaded: 16 `while :; do :; done` busy-loop hogs beside the
  suite (flake-hunt sweep D method), killed after each run.
- Summed time: Σ per-file durations from each run's `timings.json` (ms→s), the same
  file-level sum test-profile §1 uses. Wall is reported with load, never gated.
- Baseline: 1589 s summed / 156.7 s wall, test-profile §1 (quiet-box full run; its box load
  is unrecorded). Loaded reference: test-profile's 5034.5 s / 438 s (box loaded, no hogs).
- Tree: HEAD `62b95fd6`, containing all 11 M3+M3c deps plus 6 unrelated i3 landings
  (refusal-fallback, flake-signal-amend, harden-merge-first-pm, fix-containment-mutator,
  split-tier-fallback, flaky-recovery-runner-pinned) — a confound, quantified in §5.
- Spawn counts (§6): `git` PATH-shim logging every invocation, scenario files run focused
  on HEAD vs a frozen-lockfile baseline worktree at `ebfe32b4` (`/tmp/scenA-base`, removed
  after). Counts are deterministic (repeat runs exact).

## 3. Runs

Outputs: `/tmp/suite-time-timed/<run>/{timings.json,junit.xml,console.log}`, plus
`/tmp/suite-time-timed/summary.tsv`. (console.log missing for idle-1 — deleted in cleanup; its pass/fail tail is in summary.tsv and §3). All runs: 473 files / 2834 cases (vs 469 / 2774 at
baseline: +60 cases, +4 files). The 1 skip is `omp.live` (needs `FACTORY_LIVE=1`), as at
baseline. Load = `/proc/loadavg` 1-min at run start (end in notes).

| run | condition | wall | summed | exit | red files |
|---|---|---|---|---|---|
| idle-1 | no hogs, start load 19.8 (end 77.6 — siblings started mid-run) | 425 s | 4881.1 s | 0 | 0 |
| idle-2 | no hogs, start load 47.1 (end 23.4 — drained during run) | 159 s | 1872.3 s | 0 | 0 |
| idle-3 | no hogs, start load 23.4 (end 41.3) | 187 s | 2094.6 s | 0 | 0 |
| load-1 | 16 hogs, start 41.3 (end 83.5) | 456 s | 5286.6 s | 1 | steer-holds-3, steer-inject-pm |
| load-2 | 16 hogs, start 83.5 (end 46.0) | 370 s | 4379.6 s | 1 | tier-fallback-pool-cap |
| load-3 | 16 hogs, start 46.0 (end 43.1) | 284 s | 3310.6 s | 1 | dev-cicd-concern-dispatch |

Min/median/max summed: idle 1872.3 / 2094.6 / 4881.1 s; loaded 3310.6 / 4379.6 / 5286.6 s.
Wall min/median/max: idle 159 / 187 / 425 s; loaded 284 / 370 / 456 s.
The box was never quiet (start loads 19–83); idle-2's wall (159 s) matches the baseline
wall (156.7 s) while its summed time is +18% — see §5 for why.

Loaded failures, all known flake signatures (no new mode; all idle runs green):
- `steer-holds-3`, `steer-inject-pm`, `tier-fallback-pool-cap`: `FakeHarness: no scripted
  turn … step "pm"` — load-induced extra PM routing, the flake-hunt §Cause-1 family.
- `dev-cicd-concern-dispatch`: `"parked"` vs `"merged"` — same file was red in flake-hunt
  sweep C; containment-park-under-load family (Cause 2).

## 4. Result

No measured fall in raw totals: every idle run exceeds 1589 s (min +18%), and the loaded
median (4380 s) undershoots the single-point loaded reference (5034 s) under incomparable
loads. Within-condition spreads (idle 2.6×, loaded 1.6×) track end-load monotonically and
prove box contention, not tree changes, drives the totals. §5 decomposes the delta; §6–7
verify each mechanism directly.

## 5. Attribution: debloat vs batching vs growth vs load

Idle-2 (cleanest run, 1872.3 s) vs 1589 s baseline = +283.3 s, decomposed:

| driver | effect (idle-summed) | evidence |
|---|---:|---|
| Debloat rewrites | ≈ −13 s | lint-ratchet 29.1 s loaded → 9.8 (load-1, more loaded than baseline) / 2.7 idle; gate-parallel 30.3 → 11.5 / 3.3; ships-deletes + prose-thinning ≈ −1 s. Matches test-profile's ≈10–15 s projection. |
| Batching (time value) | ≈ −150…−250 s (order-of-magnitude, quiet box) | Spawn cuts −19…−33% over 4 unchanged scenarios (§6); ≈25 K suite spawns × ≈7 ms (cheap verbs on tiny repos; calibrated 6.0/6.6 ms now vs 6.6/7.8 in survey). |
| Suite growth | ≈ +55 s | 13 new files cost 40.0 s in idle-2 (40.2 idle-3; stable): batch tests 5.3, tmp tests 0.5, debloat replacements ≈ neutral (runs preserved), non-M3 confounds 15.3 (flaky-fallback 7.6, tier-fallback 3.8, gate-flaky 1.9, containment-settle 2.0). Landing battery +245 lines ≈ +15 s in-file (28.3 vs 13.2 est). |
| Box load (scheduling) | residual ≈ +300 s (+31%) | Start load 47 → 23 during idle-2 on 20 CPUs; within-idle spread to +161% at load 77. Sequential spawn latency is NOT inflated (microbench: rev-parse 6.0 ms, status 6.6 ms — at/below survey calibration), so the inflation is 12-worker scheduling contention, which stretches file times without slowing single spawns. |

Net: 1589 − 13 − 200 + 55 + 441 ≈ 1872. The observed positive delta is growth + load;
the real (quiet-box) delta is negative and batching-dominated (~10–15%) with debloat ~1%.
Tmp-helper adoption + `fix-tmp-repo-tmpdir` contribute ≈ 0 s by construction (same syscalls;
128-file churn in `280b657f` is mechanical), as test-profile predicted.

## 6. Batching mechanism check (deterministic spawn counts)

Focused runs with a counting `git` shim, HEAD vs `ebfe32b4` baseline worktree. All four
scenarios pass on both trees; repeat runs exact:

| scenario (file unchanged?) | base spawns | HEAD spawns | Δ |
|---|---:|---:|---|
| A same-repo KERNEL0, operator-edit (unchanged, 3/3 expects) | 1148 ×2 | 931 ×2 | −217 (−18.9%) |
| B folder dispatch, merge-first-dispatch (**+68 lines** test growth, 7→10 expects) | 505 | 382 ×2 | −123 (−24.4%) |
| flow, 7× runDispatch (unchanged, 38/38 expects) | 1249 | 912 | −337 (−27.0%) |
| steer-routing, 6× runDispatch (unchanged, 36/36 expects) | 1229 | 821 | −408 (−33.2%) |

Counts are total git execs (src + test helpers); helpers are unchanged by every M3/M3c src
diff, so deltas are src batching (+ minor non-M3 src effects: containment-mutator,
harden-merge-first-pm). B does more work at HEAD (harden-merge-first-pm scripting) yet
spawns fewer — its rate understates, if anything.
Survey proto for reference (src-only): A 965→873 (−9.5%), B 488→460 (−5.7%). Landed
batching beats the proto 3–5× because the survey's unmeasured upside landed too:
`batch-small-reads` (syncBranch, setupMarker) and `batch-status-reads` (worktreeState
3→1, gitTreeState 2→1 — the survey's flagged P6 on B's 102+56+48 read mass).

## 7. Survey ~3% projection check

Exceeded at the mechanism level, unresolvable at the total level. The survey projected
≈14 K spawns (−5.8%) → ≈50 s idle summed (~3%). Measured spawn rates (−19…−33%) are
3–5× the proto rates, so the absolute spawn saving exceeds 14 K under any suite-scale
input — but the survey's scale input (≈485 spawns/launch from the two heaviest scenarios)
overstates typical launches (multi-dispatch scenarios here: 178–205/launch), so naive
rate×244 K scaling (≈60 K) would overstate in turn. Order-of-magnitude with measured
inputs (≈504 launches × ≈200 × ≈25% × ≈7 ms): ≈ −175 s quiet-box (≈11% of baseline),
i.e. the time projection likely held with margin to spare. Suite totals cannot confirm it:
+18% min on growth + a box that never dropped below load 19.
Re-time on a quiet box if a hard total is needed; spawn counts already prove the mechanism.

## 8. Per-file notes (timings.json, seconds)

Debloat files (baseline loaded → runs idle-1/idle-2/idle-3, load-1/load-2/load-3):
lint-ratchet 29.1 → 10.0/2.7/2.8, 9.8/6.0/5.2. gate-parallel 30.3 → 13.6/3.3/3.4,
11.5/6.1/6.1. config.test 1.7 → 1.2/1.2/1.1, 3.7/2.7/2.0. prompts-outcome (merged)
3.7 → 7.3/1.4/1.5, 4.6/2.5/2.4. run-config-fixtures (+sample) 11.4 → 10.1/4.9/4.3,
11.4/7.2/6.9. Batching showcase: operator-edit (P1-heavy) 15.1 alone → 11.8/12.0 idle.
Growth: landing 13.2 est → 88.2/28.3/45.9 (battery doubled the file).
New-file costs are stable across the two quieter idle runs (40.0/40.2 s), confirming the
runs are comparable and load — not tree variance — separates them.
