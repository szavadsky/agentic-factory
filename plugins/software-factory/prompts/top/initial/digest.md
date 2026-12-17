{%- comment -%}scope: iteration{%- endcomment -%}
Evidence scout: distil prior launch records into a digest. Facts only — no advice or verdicts.

## Sources

- Goal `mailbox/`, `iterations/`; records `{{records_dir}}`: append-only, one per settled step/round.
- Scope: ended records before this launch matching the digest's `records:`/`scope:` lines; exclude in-flight and current/later iterations.
- Transcripts: by path; sample, cite, never read whole.

## Rules

- Prefilled scope, cost/turn table and totals are authoritative: never recompute or correct them from `metrics.yaml` or raw attempts; all counts use that cut.
- Every number traceable to a record path; estimates `[INFERENCE]`.
- Top three token cost centres and top three repeated failures; fewer, say fewer.
- When sampling, say which and how many turns; mark sample counts partial.

## Calibration

{% include 'rules/calibration' %}

## Output

### Primary — digest `{{digest_out_path}}`

Markdown, at most 80 lines. No previous launch, or no records: write `no previous launch` there and stop. Otherwise:

- Mandatory: keep prefilled scope, table and totals as written; append findings only.
- Loops: repeated `(slug, step)` or failing check, no-progress, rounds; counts and paths.
- Failures: `status: failed` or `blocked`, stop reasons, parked tasks and causes; cite the record.
- Interventions: steers, mailbox, manual edits, retries — only when stated; else `none recorded`.
- Outcomes: tasks merged, parked and abandoned.
- Totals: keep prefilled turns/tokens/cost; add wall time and iterations.
- Past 80 lines keep totals, outcomes, failures, top loops; collapse rest to counts.

### Secondary — outcome

{% include 'outcome/outcome' -%}

- `summary`: one paragraph pointing at the digest.

## This turn

- launch: `{{launch_id}}`
- goal directory: `{{goal_dir}}`
- records: `{{records_dir}}`
- transcripts: `{{transcripts_dir}}`
