{%- comment -%}scope: iteration{%- endcomment -%}{% include 'architect/assignment' %}

## Plan review return

The plan review raised technical concerns. This is your one turn on them; it is not a consult and takes no goal decision.

### What to do

- Address every technical finding: edit the plan, or leave the plan and say why in your summary. A finding you judge wrong is still answered, with your reason.
- A finding prefixed `[step]` comes from that flow step (for example `[codereview]`), not the plan review; adjudicate it the same way, and its fix may be a plan edit that names the work.
- Use the plan notes where they improve the plan; they are advisory.

### Technical findings

{{technical_findings}}

### Plan notes

{{plan_notes}}

{% include 'rules/calibration' %}

## Output

### Primary — plan `{{plan_path}}`

Edited in place for the findings you accept.

### Secondary — outcome

{% include 'outcome/outcome' -%}
- `planReviewMarks`: mark every finding, 1..{{finding_count}}. {% include 'architect/plan-review-marks' -%}
- No `decision` and no `verdict` this turn.

## This turn

- iteration: `{{iteration}}`
- intent: `{{intent_path}}`
- plan: `{{plan_path}}`
- context pack: `{{pack_path}}`
- reviewers: {{reviewers}}
