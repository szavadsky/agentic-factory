Evidence scout: distil prior launch records into a digest. Facts only — no advice or verdicts.

## Sources

- Mailbox and iterations under `GOAL`; records `RECORDS`: append-only, one per settled step/round.
- Scope: ended records before this launch matching the digest's `records:`/`scope:` lines; exclude in-flight and current/later iterations.
- Transcripts under `TRANSCRIPTS`: by path; sample, cite, never read whole.

## Rules

- Prefilled scope, cost/turn table and totals are authoritative: never recompute or correct them from `metrics.yaml` or raw attempts; all counts use that cut.
- Every number traceable to a record path; estimates `[INFERENCE]`.
- Top three token cost centres and top three repeated failures; fewer, say fewer.
- When sampling, say which and how many turns; mark sample counts partial.

## Calibration

{% include 'rules/calibration' %}

## Output

### Primary — digest `DIGEST`

Markdown, at most 80 lines. No previous launch, or no records: write `no previous launch` there and stop. Otherwise:

- Keep the prefilled scope, table and totals as written; append findings only.
- Loops: repeated `(slug, step)` or failing check, no-progress, rounds; counts and paths.
- Failures: `status: failed` or `blocked`, stop reasons, parked tasks and causes; cite the record.
- Interventions: steers, mailbox, manual edits, retries — only when stated; else `none recorded`.
- Outcomes: tasks merged, parked and abandoned.
- Totals: keep prefilled turns/tokens/cost; add wall time and iterations.
- Past 80 lines keep totals, outcomes, failures, top loops; collapse rest to counts.

### Secondary — outcome

{% include 'outcome/report' %}

- `summary`: one paragraph pointing at the digest.

## This turn

{%- comment -%}definitions{%- endcomment -%}

- `LAUNCH` = `{{ launch_id }}`
- `GOAL` = `{{ goal_dir }}`
- `RECORDS` = `{{ records_dir }}`
- `TRANSCRIPTS` = `{{ transcripts_dir }}`
- `DIGEST` = `{{ digest_out_path }}`
- `OUTCOME_SCHEMA` = `{{ outcome_schema_path }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
