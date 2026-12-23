# Checker/consult window as an XState v5 statechart (PoC)

## What it shows

`checkerWindow.ts` re-expresses the coordinator's checker/consult bookkeeping as one XState v5 machine folded from `StepRecord`s. Each scope is either `goal` (no architect) or an epic; all scopes use the same `setup()` machine with `{ scope, bound }` input.

**Record classification per scope**
- counted agent `plancheck` in this scope → `CHECK_COUNTED` (verdict, follow-up slugs);
- other non-recovery-sealed agent `plancheck` → `RESUME_OBSERVED` (summons only; unscoped and no `endedAt` requirement);
- recovery-sealed crash (`infra`/`crash` + `orphan.closedBy === "recovery"`) → ignored;
- ended `plan-check-routes` → `ROUTES_RECORDED` (accepted routes with `continue`/`leave`, baseline `planCheckFindings`, or failed record with no `planCheckRoutes`);
- counted agent `architect` → `CONSULT` for every scope; counted agent `subarchitect` → `CONSULT` only for its own epic.

**Context**: rounds used (`checksUsed`), retained checks/routes, sticky referral flag and reason (`routed`, `routedReason`), last consult seq, latest resume summons per iteration. States `open` / `referred` track the recomputed referral flag.

**Derived outputs**: next round number, routed-since-consult, budget spent, `consultGate` answer (plan true/false), and `planCheckSummonsArchitect` for the goal machine.

`boundary.ts` is a decision-level sample statechart: no plan skips checks; forced (relaunch / drained epic / urgent steer) runs one status-only goal check then consults; ordinary walks injected epic order then goal, each check-or-skip by injected window gate; continued → waves; baseline → waves with cause; infra → blocked; gate order forced, routed, no plan, pending steer, injected `readyWork` guard, else consult. Comments mark configurable vs locked transitions.

## How to run

```sh
bun install && bun test
```

Measured with the then-pinned Bun; installs xstate 5.33.5.

## Results (measured)

- `bun test`: 13 pass, 0 fail (11 tests in `boundary.test.ts`, 2 in `differential.test.ts`).
- Differential: 120 seeded sequences × 30 records = 3600 records; 10800 scope-record folds (goal, epic alpha, epic beta); 129044 comparisons; 0 mismatches.
  - After every record each scope is compared against real `planChecksSinceConsult`, `consultGate` (plan true and false), `nextCheckerRound`, `planCheckRouted` per retained check, `checksSinceConsultRouted`, `planCheckSummonsArchitect` (iterations 1–3), and the classifier's `countedRecord`/`recoverySealedCrash` against real `isCountedRecord`/`isRecoverySealedCrash`.
  - Generated record counters: `plancheckAgent` 1433 (`plancheckGoal` 454, `plancheckEpic` 979; `progressWithFollowUps` 346, `progressNoFollowUps` 285, `architectVerdict` 268, `noVerdict` 242; `sealedPlancheck` 171, `unendedPlancheck` 121), follow-up kinds amend 85 / cancel 104 / replace 102 / split 85 / missing-dep 79 / unmerged 99 / new 115, `routeAction:continue` 344 / `routeAction:leave` 341 entries, `routesWithFindings` 167, `routesFailed` 275, `countedArchitect` 279, `countedMatchingSubarchitect` 93.
- Regression scenarios: 10 scenarios, 846 parity comparisons, 90 expectations, 0 failures; all report ok:
  - `sticky-leave-after-clean-fresh-round` (4 records, 12 expectations, 56 comparisons)
  - `sticky-baseline-findings-all-continued` (3, 8, 44)
  - `recovery-sealed-crashes-ignored` (8, 16, 220)
  - `summons-latest-by-seq-and-no-verdict` (2, 2, 30)
  - `summons-no-verdict-and-live-crash` (5, 6, 76)
  - `saga-checker-budget-stops-second-escalation` (6, 16, 190)
  - `epic-drain-budget-alone` (3, 12, 102)
  - `epic-drain-only-routed-epic` (2, 6, 42)
  - `forced-status-only-check-no-followup` (2, 6, 26)
  - `rounds-bound-default-and-knob` (2, 6, 60)
- `boundary.test.ts`: 11 synthetic tests pass, covering no-plan skip, forced priority and status-only check→consult, forced/ordinary infra block, epic order and window skip, continued→waves, baseline→waves with cause, injected ready-work guard branches, spent-budget skip, and routed goal check consult.

## LOC: machine + classifier vs replaced real functions

`checkerWindow.ts`: 512 lines (`wc -l`; 432 code, 49 comment-only, 31 blank).

Real function lines replaced (export line through closing brace, comments inside included):

| file | function | lines | count |
| --- | --- | --- | --- |
| `plan-check.ts` | `planChecksSinceConsult` | 118–144 | 27 |
| `plan-check.ts` | `consultGate` | 155–170 | 16 |
| `boundary-checker.ts` | `nextCheckerRound` | 107–112 | 6 |
| `boundary-checker.ts` | `planCheckRouted` | 120–148 | 29 |
| `boundary-checker.ts` | `checksSinceConsultRouted` | 156–163 | 8 |
| `resume.ts` | `planCheckSummonsArchitect` | 34–52 | 19 |
| `cause.ts` | `isRecoverySealedCrash` | 46–54 | 9 |
| `cause.ts` | `isCountedRecord` | 57–59 | 3 |

Query functions subtotal: 105 lines; including the two cause predicates reimplemented inline in the classifier: 117 lines. The statechart file also contains event/type declarations, reason strings, per-check routing details, and seq-order handling beyond the replaced functions.

## Not covered

- Agent/PM effects: `runPlanCheck`, `runPlanCheckRound`, validation, briefs, packs, and `runChecker`/`forcedCheck` execution are not run; the PoC folds records and classifies events only.
- `boundary.ts` is a synthetic decision sample with caller-supplied outcomes (`clean.routed`, `continued`, `baseline`, `infra`); it has no differential against the live kernel.
- `latestPlanCheck` and response-pack status are not modeled.
- The full `boundaryGate` ready-work computation (holds, dependencies, dev gating, base findings, inbox scan) is not reimplemented; it is an injected `readyWork` guard.
- `dispatch-epic-check` stage effects (open epic list, drain causes, stop file) are not modeled; its window queries (spent budget alone vs routed) are covered.
- Stop-file branches are not modeled (no filesystem access).
- The boundary sample takes `checkerRoundRouted`'s live result as `clean.routed` rather than deriving it from an executed round; the record-only `planCheckRouted` used by the window is covered by the differential.
