# Check catch survey (check-catch-survey)

Survey for `cause-kinds-and-tolerances-cut`, `validator-rules-cut`, and
`turn-check-escapes`. Per item: real catches (record ids), false alarms,
buggy / misconfigured / flaky exposure, keep / merge / remove, escape path.
Escape = an existing adjudicator — infra agent, decider (decide turn), PM
stall turn (`parkRoutes` in `.factory/repo.yaml`), architect boundary
consult, or operator steer — overriding with a recorded reason visible in
status. No generic override framework (plan rule).

## Evidence base and limits

- Raw `records/` directories are absent in every local store checked
  (16 goals under `agentic-swarm.wt/v3/.factory/artifacts/`: antizombie,
  architect, bug-reports, bugreport2, bugreport3, bugreport4,
  commit-messages, debloat, denovo-delta, dogfeed, full, gates-fastslow,
  multi-repobugreport, multirepo, repair-flaky, scalability; plus
  bugreport5). Counts below therefore come from the derived views those
  records produced, which retain record ids: final `status.json` per goal,
  `iterations/*/context-data.json` (81 files), `iterations/*/summary.md`
  park-by-cause tables and park lists, and `metrics.yaml` gateFlakes.
  Verdicts resting only on derived aggregates are marked as such;
  replaying raw records was not possible on this host. `[INFERENCE]` flags
  where a count is reconstructed.
- Customer evidence: bugreport5 `intent.md` FI-124 (gate env), FI-122
  (first reject parks), FI-136 (PM validator vs prompt; 0-test JUnit),
  FI-137 (upscope park), FI-138 (continuation base `setup` park).
- Code at HEAD: `src/kernel/types/state.ts:18-51` (32 cause kinds),
  `src/kernel/cause.ts` (legacy prefixes), `parkRoutes` in
  `.factory/repo.yaml` (17 kinds routed).

Aggregate park-by-cause across all iteration summaries (126 parks):
infra 35, failed 24, empty-diff 23, containment 21+1, merge-failed 7,
gates 5, refused 5, upscope 2, base-conflict 1, blocked 1,
review-rejected 1. Final `status.json` snapshots add: note 61 (cancel
annotations, mostly re-slugs), containment 8, failed/infra/refused 1 each.
Context-data snapshots (deduped goal/iteration/slug/kind): containment 39,
infra 15, failed 7, merge-failed 3, refused 1. Every other kind below has
zero park-by-cause firings in these views — the table says what the code
does with it instead (signal, drain, record-only, or legacy-only).

## Park-cause kinds (32)

| Kind | Real catches / false alarms (evidence) | Buggy / misconf. / flaky | Verdict | Escape |
|---|---|---|---|---|
| `gates` | Real: 5 by-cause parks (full i1 2, i6 1; bugreport3 i1 1; debloat i4 1). No false alarm recorded. | Misconf.: inherits gate timeout/env defects. Flaky: inherits gate flakes (below). | **Keep.** Terminal park after fix rounds + decider. | Decider approve overrides red; PM `gates` route amend (fix turn). |
| `conflict` | 0 parks: absorbed by single resolve turn (`flow-gates.ts`, `derive-task-gates.ts:267`). | Misconf.: head moves mid-turn manufacture conflicts. | **Keep** as signal kind. | Resolve turn; decider reject keeps kind (`MECHANICAL_PARK_KINDS`). |
| `base-conflict` | Real: 1 park (full i1). Producers: `flow-sync.ts:139`, `flow-pending.ts:141`, steward merge. | Misconf.: continuation-base drift (FI-138 shape). | **Keep.** Distinct stage from `conflict` (dispatch-time base vs turn-end head). | PM route; steward re-sync. |
| `no-progress` | 0 parks. Producer: `integrate/landing.ts:182,219` (branch unchanged since dispatch). | Low. Overlaps `empty-diff` semantics. | **Keep.** Merge candidate with `empty-diff` only if `cause-kinds-cut` wants one zero-change kind; stages differ (landing vs implement). | Decider; PM route amend. |
| `empty-diff` | Real parks 23, all full i1 (`records/00026-i1-canary-command-park-r1`, `00044-i1-cap-falls-back-park-r1`, `00147-i1-coding-rules-config-park-r1`, …). False-alarm share proven: cleanliness scope rule (below) reddened checks so implementers committed nothing — i1 summary: zero-edit parks 33/154, empty-diff 23. | Buggy (via cleanliness): yes, i1. Flaky: no. | **Keep kind, remove automatic park** when the red is a contested cleanliness/containment finding: one decider-overridable finding instead (turn-check-escapes regression). | Decider override (new); PM route amend. |
| `round-limit` | 0 parks as own kind; parks via decider-spent carry the signal kind (bugreport3 i1 `00181-i1-plan-amend-park-r2` "decider spent its 3 calls"). Producer: `derive-task-verdict.ts:396` ternary. | Low. Duplicate of sibling kind. | **Merge** into `change-requests-exhausted` (one budget-exhausted kind; detail carries verdict). Legacy list keeps parsing. | Decider spent → PM stall route. |
| `change-requests-exhausted` | Real mechanism: `raiseBudgetSignal` parks only after decider spent (see above). | Low. | **Keep** (the merged budget kind). | PM stall turn. |
| `overflow` | 0 parks. Harness stop cause (`harness/*/classify.ts`), signal kind in `derive-task-turn.ts:127`; decider owns next move. | Flaky: context overflow is load/content dependent, never a task defect. | **Keep as signal only**, never terminal alone (already true). | Decider approve/changes/retry-step. |
| `infra` | Real: 35 parks, all full i3 "gate could not start: tests" (`records/01141-i3-lib-frontmatter-park-r1`, `01146-i3-merge-gate-retry-park-r1`, `01167-i3-no-delivery-spike-park-r1`, …). False share proven: cause was the 300 s tests timeout vs ~292-364 s suite wall (full `infra.yaml`: timeoutSec 300→900), i.e. misconfiguration recorded as infra. | Misconf.: **yes, proven**. Flaky: yes (load-bound timeouts, bun 5 s per-test timeouts under 12-worker load). Buggy: conflates timeout with could-not-start. | **Keep.** Split detail (timeout vs start failure) stays in `detail`; fixing timeouts is `gate-verdict-and-env`/`cut-gate-baseline`, not a kind cut. | Infra agent (incident verdict); PM `infra` route leave, exception amend when same gate passed elsewhere. |
| `infra-repeat` | 0 parks in any view. Signal at 2nd repeat (`derive-task-gates.ts:324-355`); park only if decide turn also stops twice. Plan already names it removed (`plan.md` legacy-kind rule). | Low; kind adds a near-duplicate of `infra`. | **Remove kind** (legacy list). Keep the 2-repeat counter under `infra` signal. | Decider; infra agent. |
| `setup` | Real: worktree-setup failures (`flow-worktree.ts:21`). False/misconf. proven: FI-138 — all-repos predecessor-branch check bricks successor on manifest drift, non-retriable, no repo named. | Misconf.: **yes** (FI-138). Buggy: all-or-nothing check observed after side effects. | **Keep kind.** Fix tolerance in `continuation-base-per-repo`, not here. | PM `setup` route leave; exception amend once setup fixed on head. |
| `containment` | Real parks: full i5 21 unique slugs (`records/01368-i5-classify-errors-park-r1`, `01378-i5-decider-bounded-park-r1`, `01382-i5-dry-run-follow-ups-park-r1`, `01482-i5-saga-holdback-park-r1`, `01629-i5-semaphores-migrate-park-r1`, …; i5 summary "Parked by root cause" lists 21, repair-flaky i3 +1). Intent's "44 records over `infra.yaml`" counts implement+park mentions (42 = 21×2 in i5 summary) `[INFERENCE: exact 44 not reconstructable from derived views]`. False alarms proven: all 21 i5 parks are the goal's own `infra.yaml` changed by kernel-adjacent turns — the check charged tasks for a surface they did not own. | Buggy: **yes, proven** (own-surface false positives). No escape existed: only a new goal. | **Keep check and kind; remove no-escape behaviour** in turn-check-escapes: report once per cause, own surfaces exempt, decider/operator override recorded. | Decider / operator steer override (to add); PM route amend. |
| `outside-change` | 0 parks. Producer `worktree/containment-checks.ts:227`; explained outside moves are the moving-world concern. | Misconf.: sandbox off ⇒ every legitimate outside edit looks like a breach. | **Keep**, shares containment escape; `containment-outside-moves` makes explained moves note-once, never charged. Do not merge into `containment` yet — surfaces differ for that task. | Operator steer / decider (shared containment escape). |
| `integration-moved` | 0 parks (retryable by design: re-sync then merge, `integrate/landing.ts:338,443`). | Flaky-adjacent: parallel merges move head under a task; mechanical git fact, not agent defect. | **Keep.** | Automatic re-sync; PM route on repeat. |
| `budget` | 0 parks; no `makeCause("budget")` producer at HEAD (legacy prefix `cause.ts:79` + drain mapping `dispatch-end.ts:266` only). | n/a. | **Remove as park producer** (already none); keep legacy parsing + drain use. | Drain/boundary consult. |
| `steer` | 0 parks; drain kind only (`dispatch-admit.ts:67`, `dispatch-urgent.ts:48`). Real effect: goal/epic holds pause dispatch. | Misconf.: hold outliving its steer would stall silently. | **Keep as drain kind, not a park kind.** | Operator answers steer; hold lifts. |
| `blocked` | Real: 1 park (full i1) + agent terminal status (`derive-task-decide.ts:39`). | Low. | **Keep.** | PM route leave → architect; exception amend (test/env conflict). |
| `upscope` | Real: 2 parks (full i1). Harm proven as latency, not falsity: FI-137 — park idles dependents a whole iteration; same-iteration-only escalation drops N+1 parks. | Buggy (routing): yes — correct signal, wrong mechanism. | **Remove park kind** per `upscope-merge-follow-up` (already decided in plan): upscope merges + follow-up task. Legacy list keeps parsing. | Reviewer `upscope: yes` + merge; architect consult for scoping only. |
| `failed` | Real: 24 parks (full i1 14; denovo-delta i2 6; bugreport2, debloat, full i2 1 each). Context-data detail example: "invalid outcome: no outcome after repair" (denovo-delta `adjudicator-loop-bounds`). | Low. | **Keep.** | PM route (kept branch amend). |
| `review-rejected` | Real mechanism, wrong tolerance: FI-122 — in slice1 goal, 36 review rejects all first-in-revision, 25 followed by adjacent `review-rejected` park (`03228`→`03230`, `03375`→`03377`). Local stores: 1 park (gates-fastslow i1). | Buggy (tolerance): yes — first reject parked with no round bought. | **Remove independent producer** per `reject-is-change-request`: reject spends the change-request bound; park then arrives as `change-requests-exhausted`. Legacy list. | Decider/reviewer next round; PM route leave→architect until cut lands. |
| `refused` | Real: 5 parks (gates-fastslow i1 2, i2 1; repair-flaky i2/i3 1 each; e.g. `records/00140-i1-qa-slow-overlay-park-r2`, provider `reasoning_extraction` refusal). | Flaky: provider-side refusals are not task defects. | **Keep.** | PM route leave→architect; exception amend by restating brief. |
| `invalid-outcome` | Real: 0 by-cause parks (absorbed into `failed` detail) but repeated firings: `records/00069-i1-pack-gate-tiers-park-r2`, `00028-i1-survey-dupes-park-r1` ("no outcome after repair"); debloat i4 `survey-dupes` invalid outcome (design selector). Producer: decide-turn settle-nothing + reminders exhausted. | Buggy: outcome contract is ours; a kernel-side schema drift looks identical to agent breach. | **Keep.** | PM route leave→architect; exception amend when breach is mechanical. Fresh-session judge turn first (`agent/turn.ts:396`). |
| `merge-failed` | Real: 7 parks, full i3 (same gate-could-not-start wave at landing; context-data: `cli-ops`, `semaphores-core` "infra: gate could not start: tests"). | Misconf.: inherits tests-timeout defect. | **Keep.** Landing-stage twin of `infra`; merging the kinds would lose the stage. | PM route amend (kept branch); steward retry. |
| `quarantine` | Real records, 0 parks: `task-quarantine` rides along without numbering an iteration (`derive/state.ts:64-71`); unreadable task files quarantined, goal continues. Also flaky-gate quarantine ledgers (`gate-identity-ledger-flaky.ts`). | Low. | **Keep** as record kind. | Fix task file / gate; architect consult reads quarantine report. |
| `held` | 0 parks. Steward-candidate kind (`steward/candidates.ts:53,321,342`): held = unresolved rival candidate, park deferred to steward. | Low. | **Keep** (steward-internal, not a terminal park). | Steward next round; PM route by underlying cause. |
| `stuck` | 0 parks. Producer `next.ts:38,52,71` (no next action / step not configured). | Misconf.: a stuck park is a plan/config defect by definition. | **Keep.** | PM route leave→architect; exception amend once flow configured. |
| `resume` | 0 parks. Producer `launch-phases.ts:66` (gate refusal on relaunch) + legacy harness-cannot-resume text. | Buggy (mechanism): resume-as-special-path is the defect `resume-is-normal-dispatch` removes. | **Remove park path** with that task; legacy list. | Normal dispatch; operator steer. |
| `gate-flake` | Real records: metrics gateFlakes full 19, repair-flaky 5, debloat 3, scalability 2, gates-fastslow 1 (per-iteration values in `metrics.yaml`; totals are last value). Never a park: `record.ts:131` appends flake record, gate flips green. | Flaky: **yes by definition** — the rerun is the tolerance. Buggy risk: same-tree rerun masks order-dependent flakes. | **Keep record; remove from park-cause producers** (it already never parks). Cause enum membership is record vocabulary, keep accepting via legacy list if cut from producers' type. | Decider sees flip; flaky quarantine after 2 flips (`gate-identity-ledger-flaky.ts:23`). |
| `note` | Real: 61 final-status annotations (cancel/re-slug reasons, auto-merge notes `kept-land.ts:254,320`, steward skips). Not a park cause. | Low; risk is noise, not wrong stops. | **Keep** as annotation kind. | n/a (informational). |
| `boundary` | 0 parks; drain/end-of-iteration aggregate (`dispatch-end.ts:261-295`). | Low. | **Keep internal.** | Boundary consult. |
| `error` | 0 task parks; goal-launch/dispatch failures (`launch-goal.ts:124`, `dispatch.ts:322`). | Low. | **Keep internal.** | Operator relaunches; infra agent. |
| `unknown` | Fallback only (`derive-task-facts.ts:116,123` "parked without a recorded cause"; `cause.ts:135` unparseable legacy). 0 by-cause parks. | Buggy: masks the real cause when it fires — that is its job risk. | **Keep as fallback only.** | PM/architect reads record detail; route by detail. |

Net for `cause-kinds-and-tolerances-cut`: remove producers for
`infra-repeat`, `round-limit` (merge), `upscope`, `review-rejected`,
`resume`, `budget` (park use), `gate-flake` (park use). Keep the other 25
kinds, three of them (`steer`, `boundary`, `error`, plus `note`) being
non-park vocabulary that producers already treat separately. Every removed
kind needs the legacy-list treatment from the plan (accepted-but-unproduced,
shows original kind, `parkRoutes` advice if any).

## Tolerances

| Tolerance | Code site | Evidence | Buggy / misconf. / flaky | Verdict | Escape |
|---|---|---|---|---|---|
| Crash / infra-repeat **2** | `derive-task-gates.ts:324-355` (`recordInfraRepeat`: 2nd repeat signals; decide-turn stopped twice parks). Also covers script-reported crashes. | No false park recorded; full i3 wave (35 `infra` parks) is the unbounded-repeat cost this counter exists to stop — one signal per step-collapse instead of redispatch per task. | Low. Counting window is per-step consecutive; interleaved steps reset it (accepted). | **Keep counter=2, drop the kind** (signal rides `infra`). | Decider; infra agent for the step itself. |
| Gate flake (1 rerun) | `flow-gates.ts:56`, `infra-verdict.ts:230-262` (`rerunGateSubset` once; flip records `gate-flake`). | Real flips: 30 across stores (full 19, repair-flaky 5, debloat 3, scalability 2, gates-fastslow 1). | Flaky: yes, bounded to one rerun. Misconf.: a permanently-red gate wastes one rerun per checks round. | **Keep 1 rerun.** | Decider on second red; flaky quarantine at 2 flips. |
| Decider **2** (+1 call) | `pending-signal.ts:34-36` `decideCallLimit = changeRequests+1` (default 2 → 3 calls). Duplicated bound+1 sites: `review.ts`, `pending-signal.ts` (intent). | Real parks: bugreport3 i1 `00181-i1-plan-amend-park-r2`, debloat i4 — "decider spent its 3 calls". No false park recorded. | Low. | **Keep bound; one decision site** is `one-decision-site`'s job, needs no survey evidence. | PM stall turn owns the park after decider spent. |
| Reject strikes **2** | `reject-strikes.ts:52-63`, `flow-schema.ts:155` (default 2). | FI-122 (above): single-strike era parked 25 tasks on first reject; 2-strike fix proved a second round helps — and proved strikes are a second budget for the same decision. | Buggy (duplicated decision): two bounds govern one verdict. | **Remove** (`rejectStrikes` goes, plan rule): reject = change request under the existing bound. | Reviewer/change-request round; decider last resort. |
| Park amends **1** | `run-schema.ts:324` `DEFAULT_PARK_AMENDS=1`; enforced in PM validator `amendBudgetFindings` and `amendsUsed` counting. | No firing found in derived summaries (no "already spent 1 of 1" park); architect i1/i3 concerns reference the counting as covering amends. Absence of firings under a bound of 1 suggests it rarely binds — or parks route around it via replace/split. | Misconf.: 1 is tight for steer-driven amends; architect i3 asked whether concern follow-ups extend it. | **Keep 1** for the cut (cheap, prevents amend loops); flag evidence-thin in outcome concern. Revisit only with a recorded firing. | Architect boundary consult can direct replace/split/cancel instead. |
| Reminders **1** | `run-schema.ts:57` default 1; `agent/turn.ts:135,434` repair loop. | Real saves + real exhaustions: "no outcome after repair" parks (`00069`, `00028`, denovo i2 failed 6) mark exhaustion; repaired-turn records (`records.ts:95`) mark saves. | Low: 1 reminder = 1 extra same-session ask; judge turn follows. | **Keep 1.** | Fresh-session judge turn, then `invalid-outcome` park → PM. |
| Resume attempts **2** | `paths.ts:268`, `resume.ts:15,71`. | No "resume attempts reached limit" firing in any summary. | Buggy (mechanism): exists only because resume is a special path. | **Remove** with `resume-is-normal-dispatch`. | Normal dispatch. |
| Change requests **2** (+last call) | `change-request-default.ts:6` default 2; `review.ts` round limit bound+1. | Extensive: every review round in every store spends here; FI-122 last-call granted-call case shows bound+1 working as designed. | Low. | **Keep.** This bound absorbs reject (above) and decider (above). | Decider signal at exhaustion. |

## Checks besides parks

| Check | Real catches / false alarms | Exposure | Verdict | Escape |
|---|---|---|---|---|
| Gates (exit code + timeout + report) | Real: gate reds are the only park cause claiming code defects (`gates` 5, `merge-failed` 7). False/misconf.: full i3 35 `infra` parks from 300 s timeout under load; bun 5 s per-test timeouts flipped fast suites red under 12-worker load (full i5 debt lines). | Misconf.: timeout/env (proven). Flaky: **yes** (30 recorded flips). Buggy: report-as-verdict (next rows). | **Keep**, verdict = exit+timeout per plan; report failures inside a well-formed report still count. | Decider approve; baseline comparison (`cut-gate-baseline`); infra agent for could-not-start. |
| JUnit empty report (`junit-findings.ts:22` throws on `<testsuite tests="0">`; `gates.ts` `gatePassed` reds on `reportError`) | False alarm proven: FI-136 — shared JUnit gate against a repo with no matching tests = persistent red base in multi-repo workspaces. | Misconf.: judging a report the kernel does not own (intent). | **Remove empty-report error.** Well-formed 0-test = green with note; failures inside report still red even at exit 0. (`gate-verdict-and-env`.) | n/a after removal; decider for genuine reds. |
| SARIF / CTRF findings at exit 0 | False **pass** proven in intent: exit 0 with SARIF errors passes (`gates.ts:88` shape) while missing report hides exit code. | Buggy: yes, asymmetric with JUnit. | **Keep counting well-formed report failures (JUnit+SARIF alike per plan);** empty/missing/malformed = note, exit code shown, never decider. | Decider. |
| Gate `env:` worktree-relative rule (`repo-schema.ts:24-37` `worktreePath`) | False alarm proven: FI-124 — absolute external store path invalidated whole repo config, blocked live reload, runner stayed on stale config. Workaround was deleting the keys. | Misconf.: **yes** — rule judges values that must live outside the tree (shared build stores). | **Remove absolute ban.** Relative = per-worktree dir kernel creates; absolute passes as written (plan). Root-equivalent relative (`.`) ban keeps its separate justification (staging exclude would empty the tree) — keep that sub-rule. | Config reload outbox visibility (`config-reload-outbox`); operator edits config. |
| Containment (goal artifacts / outside paths) | See `containment`/`outside-change` kinds: 21-22 real parks, all i5 firings false (own `infra.yaml`). No recorded catch of a genuine rogue outside write in derived views. | Buggy: **proven**. Flaky: any concurrent kernel write (status/infra refresh) trips every running task — that is exactly the i5 wave shape. | **Keep check** (it is the only kernel check on agent writes besides cleanliness); **report once per cause** (same finding across turns = one record). | Shared escape to add: decider/operator override with recorded reason, shown in status (turn-check-escapes). |
| Cleanliness — scope sub-rule (historical) | False alarms proven en masse, full i1: `00146-i1-glitch-not-waste-implement-r1#1`, `00185-i1-pack-hashes-qa-r1#1` (checks record 00184: all 10 files out of scope incl. 5 in-scope), `00242-i1-pin-check-run-implement-r1#1`, `00258-i1-pm-env-notes-implement-r1#1`, `00289-i1-prompt-dry-run-lint-implement-r1#1`, `00401-i1-steward-on-red-implement-r1#1`, `00406-i1-worktree-cleanup-goal-end-qa-r1#1`. Intent: 97/97 files marked out of scope → 23 `empty-diff` parks. Root cause: package-relative scope vs repo-relative diff paths. | Buggy: **yes, proven**. | **Already removed**: `cleanliness-no-scope` merged in full i1; HEAD `cleanliness.ts` has no scope rule. Survey confirms removal; nothing to cut further here. | n/a (gone). |
| Cleanliness — remaining sub-checks (HEAD: oversized >1 MB default, disallowed artifacts/extensions, new extension, `allowedFiles` override validity) | No real catch and no false alarm found in derived views for these sub-checks. They guard large/secret files entering task-branch history (intent risk: remote backends push task branches). `allowedFiles` config errors fail the check loudly (`cleanliness.ts` override errors) rather than exempting silently. | Misconf.: 1 MB default is a guess; extension allowlist lags exotic-but-legit files. | **Keep** with shared escape; report once per cause like containment. Evidence-thin flag: first recorded firing (either way) should revisit. | Decider/operator override via `allowedFiles` in repo config (repo-layer, recorded in config) or shared escape. |
| Artifact/schema validation (repo/run/flow zod schemas, outcome schemas, task-file quarantine) | Real: invalid configs rejected at load; outcome schema drives reminders→`invalid-outcome` parks (above). False/misconf.: gate-env rule (FI-124, above) is this family's proven false alarm; `factory validate` on infra-step record threw before checks ran (full i5 debt `01363-i5-infra-r1#4`). Config cycle checked twice (zod `flow-schema.ts:342` + preflight `run.ts:140`). | Misconf.: whole-config invalidation for one key (FI-124). | **Keep schemas; remove env absolute ban; merge cycle check to one site** (`one-decision-site`). Quarantine stays (one bad task file must not block the goal). | Operator/architect edits config; reload outbox names the violation; PM routes quarantined slug. |
| PM validator rules (`pm/validation.ts` `decisionFindings`) | Per-rule below. Overall: validator is mechanical contract, but FI-136 proves prompt/validator drift caused repeated `invalid-outcome` retries with silent rollback — the false-alarm mode is drift, not any single rule. | Buggy: drift between rule table and prompts (proven). | **Keep rules; one rule table** renders prompt + validator (`pm-contract-one-source`); rejection names rule + restored files. | PM ladder next rung (retry with named rule); architect boundary for route disputes. |
| PM rule: frozen/spent slug (merged/finished/cancelled cannot amend/cancel) | No false alarm recorded. History-integrity invariant. | Low. | **Keep.** | Architect writes a new slug. |
| PM rule: amend budget (`parkAmends`) | See tolerance row. | Tight bound, no firings recorded. | **Keep 1** (above). | Architect directs replace/split/cancel. |
| PM rule: steer-held amend refused | Real mechanism: hold ledger ∩ inbox (`heldSlugs`); bugreport3 merged `held-slug-amend-refusal`. | Low. | **Keep.** Operator steer *is* the adjudicator here. | Answering the steer lifts the hold. |
| PM rule: only-amend-edits + revision exactly +1 (`taskEditProblem`) | False alarms proven as drift: FI-136 — `pm.md:93,116,132,144` guidance conflicted with validator, `restoreTurn` reverted silently, ladder retried blind into `invalid-outcome`. | Buggy: **yes (drift)**; rule itself is the guardrail that caught it. | **Keep rule, remove drift + silence** (one table; rejection names rule/files; intent turn records revert). | Ladder retry; architect. |
| PM rule: unchanged amend refused | No false alarm recorded. | Low. | **Keep.** | PM writes the change or picks another route. |
| PM rule: claim contract (replace exactly 1 base/fresh-done-when, split ≥2 with base, cancel/leave write nothing) | No false alarm recorded; structural invariants derive relies on (cancel record, derive cut). | Low. | **Keep.** `validator-rules-cut` removes only rules without evidence — these have structural evidence (derive breaks without them) `[INFERENCE: no derived-view firing counted, but tests pin them: plan-bullet-edit, pm tests]`. | PM ladder retry with named rule. |
| Intent-turn silent revert (`intent.ts:181-191` shape at intent time) | Proven harm: empty end record, main intent changed with no audit (intent evidence). | Buggy: **yes (silence)**. | **Remove silence**: revert writes record naming rule + files (`pm-contract-one-source`). Keep the revert itself. | Architect reads the record; operator steer. |
| Test-suites orphan lint (`scripts/check-test-suites.ts`, `suiteProblems`: orphan/duplicate/stale/describe-mismatch) | **Known real catch (plan-attested).** No firing record id found in derived summaries/status — evidence gap stated plainly. Mechanism is deterministic manifest-vs-disk; `run-tests-cached` short-file-set check mirrors it at gate time. | Low: false positive = add manifest entry (one line, in the same diff). Flaky: no. | **Keep** (plan: "test-suites orphan lint … stay"). Promote to recorded evidence when it next fires. | Fix manifest in-diff; no adjudicator needed. |
| Plan-amend lint (bullet-edit findings, `pm/plan-bullet-edits.ts` `bulletEdits`/`planReturnFindings`; emitter retargeted by bugreport3 `plan-amend` task, merged `65c2df1c`) | **Known real catch (plan-attested) + FI-116**: in-place plan edits could not reach issued task files, so any edit cancelled/re-slugged whole chains; the lint is what surfaces bullet↔task-file drift per slug (`plan-bullet-edits.ts:261` started-task finding). bugreport3 i1 fired it on its own branch (plan-amend parked on red lint from its own diff, then merged). | Misconf.: baseline drift could stale-flag; `reDerived` revision check is the guard. | **Keep** (plan: stays). No separate script named "plan-amend lint" exists at HEAD — this finding emitter is the mechanism; `validator-rules-cut` should name it as such. | PM amend route (amend task file + bump revision); architect reverts plan bullet. |
| Lint gate generally (`scripts/lint.ts` problems + biome/knip) | Real: bugreport3 i1 plan-amend branch red on its own `scripts/lint.ts` problem, caught pre-merge (`records/00109-i1-plan-amend-checks-r1`). Warnings alone do not red it (3930 warnings green at HEAD tree, same summary). | Flaky: prompt-lint spawning costs ~6.4 s vs bun 5 s test timeout (full i5 debt) — test-harness flake, not lint-logic flake. | **Keep** (out of cut scope; listed because plan-amend evidence runs through it). | Decider/fix turn removes the named problem. |

## What dependents should do with this

- `cause-kinds-and-tolerances-cut`: remove producers for `infra-repeat`,
  `round-limit` (merge), `upscope`, `review-rejected`, `resume`,
  `budget`/`gate-flake` park use; remove tolerances `rejectStrikes`,
  resumeAttempts. Each removal: legacy list beside `causeKindSchema`,
  derive test over a HEAD-written store carrying the kind. Keep decider
  bound, changeRequests bound, crash counter (as `infra`), flake rerun,
  reminders 1, parkAmends 1.
- `validator-rules-cut`: PM rules all keep (drift fix ≠ rule cut);
  artifact-validation cut = gate-env absolute ban only, plus cycle-check
  merge (with `one-decision-site`). Test-suites orphan lint and plan-amend
  (bullet-edit) lint stay, per plan done-when.
- `turn-check-escapes`: containment + cleanliness (remaining sub-checks)
  report once per cause and take the shared decider/operator escape;
  regression tests exactly as its done-when states (own `infra.yaml` write
  raises no containment record; all-out-of-scope cleanliness shape — now
  historical — yields one overridable finding, never an `empty-diff` park).

## Outstanding evidence gaps (for the architect)

1. Raw record replay was impossible: no `records/` directory exists in any
   checked store. Counts are derived-view aggregates; the intent's "44"
   containment records reconstructs to 21 unique i5 park records (42
   mentions). If exact record-level adjudication (real vs false per firing)
   is needed before cutting, a store with live `records/` must be supplied.
2. Test-suites orphan lint: kept on plan attestation + determinism, zero
   recorded firings found. First future firing should be cited by record id.
3. `parkAmends` 1 and cleanliness remaining sub-checks: kept with zero
   recorded firings either way in derived views.
