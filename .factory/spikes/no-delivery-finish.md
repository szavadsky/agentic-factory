# No-delivery finish: the seven exploration-stops plus the 00809 failed self-report

Verdict: two failure modes, not one. The seven i1 turns keep the base finding — `meta/muse-ember` exploration-stops after the read phase, fix by model routing. Record 00809 (`slug-intent-status`) is a different mode on its own evidence: `meta/muse-spark` delivered a 13-file tree over ~51 minutes, ended two work attempts with `end_turn` and no outcome, and the judge-only rescue (forbidden from editing) correctly diagnosed the one missing validator wire and parked the branch `failed`. Fix by reminder shape — give the rescue a bounded finish path.

## 1. Q1 preserved: the seven exploration-stops (base report)

Preserved from `.factory/spikes/no-delivery-spike.md` (`e63efa75`), unmodified: all 7 named turns (00006/00054/00064/00551/00616/00624/00726) are one mode — ember on `cmdc` ends the implement turn with its own `end_turn` 52–128 s after start, after the read phase, with zero edits and (6/7) no outcome file. Task size, prompt wording, and mid-flight questions were ruled out as primary causes; reminder shape (outcome-only repair at i1 time) explained the lock-in, not the stop.

Fix (Q1): model routing — keep `meta/muse-ember` off the implement primary tier. Post-i1 data concurs (51 implement turns, 0 on ember).

## 2. Q2 answered: 00809 is not an exploration-stop

No. Four record-verified separations, all against the seven's signature (ember, 52–128 s wall, 5.7–18.9k out-tokens, 0 edits, stop after reads):

| axis | the seven | 00809 (`end.yaml`, transcripts) |
|---|---|---|
| model | `meta/muse-ember` (all 7) | `meta/muse-spark-1.3-contributor`, xhigh, all 3 attempts |
| wall | 52–128 s, read phase only | 50m51s total (02:14:30–03:05:21 UTC Nov 26), implementation throughout |
| output | 5.7–18.9k out-tokens | 612,571 out-tokens; 25M in-tokens |
| edits | 0 files | 13 files, +349/−15 (`f4a4f965`) |

Per-attempt reconstruction from the two surviving transcripts (session `20261126T015242227Z-4e85c3`, usage fingerprints match `end.yaml` exactly):

- Attempt 1 (main, `cmdc-64f3fae2` lines 5–916; in 10,613,178 / out 291,807): 145 tool calls — 71 read, 43 search, 11 edit, 3 write. Wrote `intent-slugs.ts`, `intent-slugs-types.ts`, the 221-line test, wired `architectIntentStatusFindings` into both boundary turns, ran the new tests. Never ran gates, never wrote an outcome, `end_turn`.
- Attempt 2 (`unfinished` repair, same session lines 917–983; in 13,007,219 / out 294,635): 11 tool calls. Found `tsc` red (slug-keyed schema broke 3 test files), fixed `status`/`intent-status`/`dashboard` tests plus the dashboard fixture, re-ran typecheck to green (`$ tsc --noEmit`, no errors). Ran no tests, no gates, wrote no outcome, `end_turn`. A real resume that repeated the no-outcome ending.
- Attempt 3 (`rescue`, fresh session `cmdc-687a9e5e`; in 1,450,653 / out 26,129): judge-only prompt ("Judge that work; do not repeat it"). Read the task, judged the diff, ran the branch tests: 10 pass / 1 fail — `factory validate intent status > rejects an unknown slug in an architect outcome`, `Expected length: 1 / Received length: 0` at `intent-slugs.test.ts:208`. Wrote the `failed` outcome naming exactly that gap, schema-validated it, `end_turn`.

The `failed` self-report is therefore the rescue design working as specified, not a model giving up mid-task: the verdict author never saw the implementation live, was forbidden from closing the gap it found, and the gap was real — `validateFile` (`src/cli/commands/validate.ts`) never calls `intentStatusSlugFindings` in `f4a4f965` (`git grep` confirms the only call sites are the two boundary turns).

Salvage proof that the tree was one wire short of done: `slug-status-validate` implement r1 (`2a94103b`) sits directly on `f4a4f965` and its first hunk is `validate.ts` +23 wiring `architectIntentStatusFindings` into `validateFile`; the branch merged (`f5e8de15`), and record 01348 cancels `slug-intent-status` as "superseded; its work landed through slug-status-validate".

Caveat (strengthens the separation): the no-outcome ending itself is not ember-exclusive — spark ended twice with no outcome here, after delivering work. What distinguishes the seven is the post-read phase with zero edits, not the missing outcome alone.

## 3. Fix (Q2): reminder shape — rescue gains a bounded finish path

When the judged tree is red by a small, mechanically identified gap — the branch's own failing test names the missing call, as here — the rescue should apply the identified edit and re-run the named check before verdicting, instead of parking `failed` by rule. Judge-honesty stays (large or unclear gaps still fail), but a nearly-complete tree no longer needs a successor task to land one wire. Rejected alternatives: model (spark implemented competently; routing would not have saved the turn), task granularity (the task was 13/14ths done), prompt (the main and unfinished prompts already demanded gates plus outcome; both attempts ignored them — another line does not fix an ignored line).

## 4. Limits

- Why attempts 1–2 skipped the outcome is unrecoverable: agent message chunks are progress blurbs and thought chunks are auto-summaries; no stated reason survives in either transcript. The work-then-`end_turn` sequence is tool-log-verified, the motive is not.
- Per-attempt wall times are not recorded (`end.yaml` stamps only the turn); the 50m51s is turn-total.
