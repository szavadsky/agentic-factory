# No-delivery spike: why implementers end turns after exploration with no edit

Verdict: all 7 named turns are one failure mode — `meta/muse-ember` on `cmdc` ends the implement turn with its own `end_turn` 52–128 s after start, after the read phase, with zero edits and (6/7) no outcome file. The outcome-only repair then transcribed the failure instead of resuming work. Of the four candidates only one explains every record; the report names one fix: model routing — keep `meta/muse-ember` off the implement primary tier.

## 1. Root cause per record

Durations span 52–128 s, all on 2026-11-23 UTC. `stop: done` on every attempt = the harness classified the agent's own `end_turn` (`classify.ts:stopForStopReason`); no `truncated` (turn-limit/max-tokens) or `infra` (timeout/quota) stop fired, so no harness limit ended any of these turns. Transcripts are expired (`retentionTier: short`, session dir gone), so the final agent text survives only where the repair outcome quotes it.

| record | slug | wall | out tok | shape | root cause |
|---|---|---|---|---|---|
| 00006 | artifact-backends | 81 s | 18,908 | 2 attempts, outcome repair | Explored backends/schema/path resolution, ran the 19 backend tests green, found the remaining seam (same-repo landing on goal branch) still open with the task Unknown ("whether the goal branch is checked out at artifact-commit time") unresolved — then ended with no outcome. Model exploration-stop at an open question. |
| 00054 | cleanliness-no-scope | 79 s | 14,669 | 2 attempts, outcome repair | Read 10 files, setup exit 0, identified `outOfScopeFiles`/`maxOutOfScopeFiles`/revision flow — then ended with no edits and no outcome. Pure exploration-stop. |
| 00064 | cost-split | 52 s | 5,751 | 2 attempts, outcome repair | Explored pricing/dashboard/status/metrics/summary and ended after 52 s, the earliest stop and smallest output of the set. Exploration-stop before any edit attempt. |
| 00551 | real-names-out | 99 s | 16,042 | 2 attempts, outcome repair | Produced a plan, ran 18 baseline tests, and "ended with a question about the OpenRouter fetch URL" (outcome text) — the only record with an evidenced mid-flight question, against the standing prompt line "Questions and doubts go into the outcome, not to the owner". Question-stop. |
| 00616 | architect-flows-by-state | 120 s | 14,262 | 2 attempts, outcome repair | Mapped launch-reason routing across boundary/flow/schema/test files; no edits, no scenario test, no gates. Exploration-stop on the widest scope of the set (8 scope paths). |
| 00624 | task-types-use-when | 124 s | 18,811 | 1 attempt, no repair | Setup plus the broadest read fan-out of the set (2.5 M input tokens) — then wrote its own `failed` outcome in the main attempt admitting "no source files were edited". Deliberate early self-termination, not a missing-outcome accident. |
| 00726 | task-type-use-when | 60 s | 8,042 | 2 attempts, outcome repair | Successor task to 00624's parked zero-work branch; read schemas/prompts, no `use-when`, no `nogit` path, no tests. Repeat exploration-stop on the same content family. |

Common signature: `edits.files: 0`, `stop.kind: done`, duration 52–128 s (median 98 s) vs 504 s median for ember's 28 delivered implement turns (median out 31.9k, up to 220 files). The failed turns never left the read phase.

## 2. Candidate causes, judged

Task size — ruled out. Three named tasks were delivered as-scoped by `opencode-go/deepseek-v4.1-flash` after ember failed: artifact-backends 11+3 files (00423/00444; 00431 done with 0 files), cleanliness-no-scope 10+2 (00422/00426), cost-split 18 (00440). The other four named tasks (00551/00616/00624/00726) never got a retry turn, so no direct redelivery evidence exists for them — but size still fails as the cause: the same-shape unnamed turns redelivered (waste-to-spikes 00368 → 00541/00579/00599/00613/00631; run-configs-out-of-tests 00333 vs deepseek 00278/00310 at 23+1 files), PM revision-1 rewrites kept the same done-whens, ember itself delivered up to 220-file tasks, and task size cannot explain 52–128 s stops that never attempted an edit.

Prompt — contributing, not sufficient. The i1 prompt (base `a1bcd80f`) already ordered implement-then-verify and forbade mid-flight questions, yet ember asked anyway (00551) and skipped the outcome 6/7. The "Unknown:" lines (artifact-backends, real-names-out) read as invitations to ask. Post-i1 hardening ("An exploration is not an end", merged Nov 25 in `prompt-debloat-pass`) treats the symptom; a model ignoring the existing instruction is not fixed by another line.

Reminder shape — confirmed lock-in, already fixed. At i1 time the only repair was outcome-only (`delivery-repair.md`: "Correct only the outcome. Do not do other work"), so a turn that stopped after exploration could never resume — the repair just documented the failure. `unfinished-turn-ask` (merged Nov 23 23:54 EST, after all i1 turns) changed that, and 00980 proves recovery works (`asks: [unfinished]`, deepseek, 6 edits, `done`). But reminder shape explains the locked-in `failed`, not the initial stop.

Question asked mid-flight — instance, not system. Evidenced in 1/7 (00551). It is one surface of the model behavior below.

Model — primary cause. In i1 implement turns (154): all 24 "no outcome written" repairs are `meta/muse-ember` (38% of its 63 turns); deepseek 0/79, spark 0/10. All 10 failed zero-edit turns are ember (the 7 named plus 00368 same-shape; 00121/00333 are outcome-format failures, a different shape; 00792 is a legit deepseek `blocked` on another task's merge, a different cause). Ember ran only on `cmdc`, but the failure mode separates by model on that harness: deepseek-on-cmdc hit quota `infra` stops and recovered via fallback to `omp` (00146/00148/00375/00376/00743, all `done`), while ember-on-cmdc ended clean (`done`) with no outcome — the early `end_turn` is the model's own decision.

## 3. Fix

Model routing: remove `meta/muse-ember` from the implement alias's primary tier (process config `alternates: [implementer-b]` already encodes "retry on the other model instead of repeating the model that failed", and every observed recovery followed exactly that path). Post-i1 data concurs: 51 implement turns, 0 on ember. Rationale over re-prompting: `unfinished-turn` repair keeps the same model in-session, so ember's 38% no-outcome rate would keep burning repair rounds; routing it off implement removes the failure at the source while the unfinished repair (proven by 00980) stays as backstop for other models' rare stops.

## 4. Limits

- Per-record final-text attribution beyond 00551/00624 is inference from repair summaries, durations, and usage: transcripts expired with the short-retention session dir. The stop/duration/repair/model facts above are record-verified, not inferred.
- Original revision-0 task texts are unrecoverable (artifacts dir unversioned); §2 uses the revision-1 archive texts plus the follow-up delivery records.
