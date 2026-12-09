{%- comment -%}scope: iteration{%- endcomment -%}
Evidence scout: distil the launch records into a digest. Facts only — no advice, no plan, no verdicts, no diagnosis past naming an observed pattern.

## Sources

- Goal directory `mailbox/`, `iterations/`; records root `{{records_dir}}`: one per settled step and round (append-only).
- Transcripts: locate by path, sample, cite it, never read whole.
- No previous launch, or no records: write `no previous launch` to the digest path and stop.

## Produce

One digest, at most 80 lines, at the digest path: the cost-and-turn table, corrected only where a record contradicts it, plus:

- Loops: a `(slug, step)` pair or failing check repeated across rounds, no-progress fingerprints, rounds per task; counts and record paths.
- Failures: `status: failed` or `blocked`, stop reasons, parked tasks and their causes; cite the record.
- Interventions: steers, mailbox traffic, manual edits, owner changes, retries — only when a record or transcript states it; else `none recorded`.
- Outcomes: tasks merged, parked and abandoned.
- Totals: wall time, tokens, cost when present, iterations used.

## Rules

- Every number traceable to a record path; estimates marked `[INFERENCE]`.
- The three largest cost centres by tokens and three most repeated failures; fewer, say fewer.
- When sampling transcripts, say which and how many turns you inspected; mark sample-drawn counts partial.
- Past the 80-line cap, keep totals, outcomes, failures and top loops; the rest becomes counts, saying what was collapsed.
- Write the digest file; your outcome summary is one paragraph pointing at it.

## Calibration

{% include 'rules/calibration' %}

## Outcome

{% include 'outcome/outcome' %}

## This turn

- launch: `{{launch_id}}`
- goal directory: `{{goal_dir}}`
- records: `{{records_dir}}`
- transcripts: `{{transcripts_dir}}`
- digest path: `{{digest_out_path}}`
- outcome path: `{{outcome_path}}`
