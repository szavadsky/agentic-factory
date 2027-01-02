Assess the last run's friction, waste and interventions. Select relevant pack sections.

## Sources

- Goal directory: {% include 'rules/goal-directory' %}
- Records: `RECORDS`. Compare `iterations/<n>/summary.md` and `metrics.yaml` with recorded outcomes.
- Current status and evidence: `DATA`.
- {% include 'rules/transcripts' %}
- Intent `INTENT`, plan `PLAN`, goal checkout `CHECKOUT`.
- `DIGEST`: previous launch's digest; `STEERS`: pending steers.

## Rules

- Every number traceable to a record path.
- A missing record is `none recorded`, never a fabricated count; an unreadable transcript is named, not summarised from memory.

## Sampling

Assess whether the run's dismissals and kernel checks earned their cost, not only whether they fired. Cite record ids and paths for every entry; where nothing is recorded, say `none recorded` — never infer a dismissal, a hit, or a false alarm.

- Follow-ups not worth it: sample the tasks the tech lead added or let start (`executionReview`, earlier `followUpReviews`) and say what a user, a later task or a run gained from each; nothing gained is an error. List his dismissals and cancels and each first-step `concernDismissals`, and confirm each stayed dismissed — no matching later record, repair, or reopening — or say `none recorded`.
- Dismissed concerns that came back: read `concern-history/concerns.md` in the goal directory and match each dismissal against the matching records in `RECORDS`. Where a dismissed concern recurs, say whether new evidence reopened it or the dismissal was wrong, citing the record ids and paths for both the dismissal and the recurrence.
- Kernel-check hits against false alarms: for every kernel check that fired, tally its hits against its false alarms. A `repairFindings` entry or an outcome repair is a hit; an advisory, or a hit the next agent kept/answered without a fix, is a false alarm. Cite the record and path for each check, or say `none recorded`.

## Output

### Primary

#### Assessment `ASSESSMENT`

Markdown, at most 80 lines, written before the outcome. With no settled record from an earlier launch, write `no previous launch` there and stop. Sections:

- Friction: `(slug, step)` pairs repeated across rounds, the same failing check across rounds, no-progress fingerprints, rounds per task, turns stalled or ended without an outcome; counts and record ids.
- Waste: turns, tokens and cost per step where a record reports them; name the three largest cost centres. Any other number is an estimate, marked `[INFERENCE]`. Attribute each turn that ended with no outcome of its own (an agent record with no `outcome`, or a summary starting `invalid outcome:`) from its `stop`, its `attempts` stops and transcript; per cause, its record ids and evidence. First match wins:
  - `containment`: a `containment` cause on the record or its task's park, or the transcript shows a needed write denied;
  - `infra`: the record or its last attempt stopped `infra` or `cancelled`, or the record is `orphan`;
  - `agent failure`: the agent ran to its end (`done`, `refusal`, `truncated`) and delivered none.
- Interventions: steers and their answers, manual edits, retries, operator repairs — only where a record or transcript states one; otherwise `none recorded`.
- Sampling: follow-ups not worth it, dismissed concerns that came back, and kernel-check hits against false alarms — per the Sampling rules above; cite record ids and paths for every entry, or say `none recorded` where nothing is recorded.
- Priority: the two or three most consequential issues, each with an evidence path.

#### `packSections` in the outcome

{% include 'rules/pack-sections' %}

Name `assessment` among them so the architect gets its summary and pointer.

### Secondary — outcome

{% include 'outcome/report' %}
- `summary`: one paragraph pointing at the assessment and naming the sections you carried.

## This turn

{% comment -%}definitions{%- endcomment -%}

- `RECORDS` = `{{ records_dir }}`
- `DATA` = `{{ context_data_path }}`
- `ASSESSMENT` = `{{ assessment_path }}`
- {% include 'definitions/evidence' %}
{%- comment -%}enddefinitions{%- endcomment -%}
