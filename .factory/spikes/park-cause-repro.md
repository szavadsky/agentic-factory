# Park cause repro: wave-end park family

Verdict: one cause covers the family — a task turn's containment snapshot tears
across a concurrently landing merge's checkout sync, and the innocent turn parks
with a containment cause. Proven by three timestamped parks (snapshot +10ms,
+18ms, +31ms into the racing sync) in three family files. No park of any other
cause kind reproduced in the family files. One fix at the snapshot-vs-merge
serialization seam covers all five files. Spike-only logging was removed before
landing; the tree differs from base by this report alone.

## Cause (one class)

A merge is a script action: `admitScript` (`src/kernel/dispatch-admit.ts:263`)
starts checks/merges with no concurrency check, while agent turns are capped by
`limits.concurrency.overall` (`admitStep`, `:231`). So task B's merge lands
(refMove + syncCheckout reset/clean on the shared goal checkout) while task A's
turn runs — even with `overall: 1`.

The turn's containment snapshot (`containmentSnapshot`, via `worktreeState` →
one `git status --porcelain=v2` in `src/core/git/status.ts:122`) takes no lock,
while the merge holds `repo.writeLock` (syncCheckout, refMove) and
`integrationExclusive` (mergeTask). `git status` does not lock against a
concurrent `update-ref` + `reset --hard` in the same checkout: when the snapshot
spans the move it tears — HEAD already new, index/worktree mid-reset — e.g.
`[{D , beta.txt}, {? ?, beta.txt}]`. At settle the checkout reads clean; the
settle window (5×200ms, `settlesToStart`) re-reads clean six times, so it cannot
heal a torn *snapshot*: status mismatch → `containment: files changed outside
the worktree` park of a turn that wrote only inside its worktree → wave-end
stall PM turn → `FakeHarness: no scripted turn … step "pm"` (or a `parked`
status where the test asserts `merged`).

The design intent already says both sides must hold the same lock
(`src/kernel/integration-lock.ts:8-12`: "no turn that runs in it may overlap
one; both sides hold this same lock for their whole run") but only boundary
turns and merges take `integrationExclusive`; task-turn snapshot/settle reads
do not. That gap is the seam.

## Reproduced parks

Spike-only logging (since removed): every `appendPark` (slug, kind, detail),
every turn-start snapshot (checkout head + entries), every containment drift
(before/now entries), every checkout writer (syncCheckout, refMove, followBase,
ensureIntegrationCheckout, prepare reset/clean), every failed git invocation.
Logs kept outside git at `/tmp/parkrepro/` (since cleaned with tmp).

| # | file (test) | parked slug | cause | drifting path | writer + timestamp gap |
|---|---|---|---|---|---|
| 1 | `primary-failure-latch` (latches a failing primary effort separately from its fallback effort) | gamma (implement) | containment: files changed outside the worktree | `beta.txt` (`-D`, `-??`) in goal checkout | beta's merge syncCheckout started 11:42:39.602, gamma snapshot 11:42:39.620 (+18ms); settle clean 11:42:40.772 → park 11:42:40.822; red: unscripted pm request 5 |
| 2 | `dispatch-admission` (dispatches the unstarted task that unblocks the most dependents first) | beta (implement) | containment: files changed outside the worktree | `alpha.txt` (`-D`) in goal checkout | alpha's merge syncCheckout 11:47:05.05x, beta snapshot 11:47:05.067 (~+10ms); settle clean → park 11:47:06.243; red: unscripted pm request 14 (`00038-i1-pm-r1`), record-identical to the tests-gate red `flake-confirm-all-reds` named |
| 3 | `dev-cicd-concern-dispatch` (re-runs the named tests in the raising worktree and continues once they pass) | dev-blocked (review) | containment: files changed outside the worktree | `dev-1.txt` (`-D`) in goal checkout | dev-1's merge syncCheckout 11:49:57.712, dev-blocked snapshot 11:49:57.743 (+31ms); settle clean → park 11:49:59.170; red: `Expected: "merged" / Received: "parked"` |

Zero `ENOENT`/spawn failures in all three parks' logs; parks 1–2 under solo
ambient load, park 3 in a plan-method contended full suite.

Per family file:

- `primary-failure-latch`: park 1, containment torn snapshot (above).
- `dispatch-admission`: park 2, containment torn snapshot (above). A second
  same-signature red (unscripted pm request 14, same record id) hit the same
  test in a load suite without debug logging — signature match, no second
  attribution claimed.
- `dev-cicd-concern-dispatch`: park 3, containment torn snapshot (above); no
  solo park in 8 runs — contention widens the torn window. Two further
  `merged`→`parked` reds in another family test pair hit a load suite.
- `resume-repair-damaged-task`: no park in 8 solo runs, clean in both measured
  full suites. Same dispatch/merge machinery and same recorded wave-end
  signature (unscripted pm request 11); one cause class until evidence splits
  it — covered by the one fix, not separately proven.
- `pm-stall-zero-merge-2`: no park in 8 solo runs, clean in both measured full
  suites. Same basis as above (recorded signature: unscripted pm request 7).

## Fix (one, at one seam)

One fix covers the family: make the task turn's goal-checkout reads consistent
with merge landings. Seam: `containmentSnapshot` / `repoCheckoutStates`
(`src/kernel/worktree/containment-checks.ts`, `containment-repos.ts`) vs the
merge queue (`src/kernel/integrate/merge*.ts`,
`src/kernel/integration-lock.ts`). Shape options for the fix task (design
choice, not this spike's call):

1. Hold `integrationExclusive` (or the checkout's `repo.writeLock`) around the
   snapshot's and the settle's goal-checkout status reads, so neither spans a
   refMove/syncCheckout. Narrowest: two read critical sections, no turn-long
   hold, no merge/turn serialization. With consistent reads at both ends, an
   explained head move plus clean statuses is no breach.
2. Double-read consensus: re-read a dirty snapshot until two consecutive reads
   agree (or match a post-sync quiesce) before accepting it as the baseline.

Also close the known outside-`writeLock` writers so the lock actually excludes
them: `ensureIntegrationCheckout` and the `prepareIntegrationCheckout`
reset/clean pair (`src/kernel/worktree/checkout.ts`), which currently mutate
the checkout without `repo.writeLock`. `landStoreCommits` serializes on the
separate `checkoutQueues` mutex — unifying or ordering it against `writeLock`
is part of the same fix (deadlock order: document it).

NOT the fix: widening `settlesToStart`, a pm catch-all in tests, or retrying
the turn — the snapshot is torn before the turn runs; settle-side tolerance
cannot see it. (Settle-side torn reads are the symmetric case and the same fix
covers them.)

## Negative results and non-findings

- Overshoot control (2 full suites + back-to-back family loops at loadavg ~60):
  dispatches went `infra` (boundary stops) and two `merge-failed` parks named
  `ENOENT … posix_spawn 'git'` — spawn distress, not the family. One `spk`
  `HEAD is on "detached"` branch park co-occurred with same-second ENOENTs;
  without failure attribution it is not family evidence (a failed `rev-parse`
  in `taskBranchBreaches` also renders as "detached"). Load past the family's
  band manufactures other reds; the family reproduces at ambient contention.
- Robustness note (not the family cause): a failed status read returns empty
  (`porcelainStatus`, `status.ts:32`; `branchStatus` failure → empty
  `worktreeState`), so git spawn failures can phantom-park in both directions.
  Fix tasks may fail loudly on read errors instead; evidence: the overshoot
  ENOENTs.
- `dispatch-admission` confirmed as the same cause class, not a new flake.
- Non-family reds observed under contention and left unclassified (out of
  scope): `steer` and `turn-failures` unscripted-pm reds (same wave-end
  signature, consistent with a dispatch-generic mechanism) and one `saga-e2e`
  infra stop on an unscripted implement turn (different shape).

## Method and rates

- Solo per-file loops, ambient host contention: 40 runs → 2 wave-end reds
  (primary 1/8, dispatch-admission 1/8), both proven torn snapshots; other
  files 0/8 each with zero unscripted parks.
- Plan-method contended full suites (2 loads + measured, `--parallel=12`
  each, same tree), 2 rounds = 6 suites: 4 family-signature reds (measured
  dev-cicd with proven park 3; load dispatch-admission pm-14; load dev-cicd
  `parked` ×2). Round-2 load1 died pre-summary after its 3 reds (cause
  unconfirmed, no OOM line); it was load, not measurement.
- Direct `bun test` was run at the worktree root, so 10 pre-existing broken
  `bootstrap/reports/…/repro/*.test.ts` files (bad imports, outside the gate's
  package scope — the ten-run baseline shows none) error in every full suite;
  excluded from all red counts above.
- Repro widener for fix tasks: loop `primary-failure-latch.test.ts` and
  `dispatch-admission.test.ts`; contention widens the torn window because git
  ops slow under load.
