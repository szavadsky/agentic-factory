{%- comment -%}scope: iteration{%- endcomment -%}{% include 'architect/assignment' %}
{% include 'architect/goal' %}
{% include 'author/architect/body' %}

{{ saga_reminder }}## Plan review marks

In `## Plan review`, mark every numbered finding in your outcome `planReviewMarks`. {% include 'architect/plan-review-marks' -%}

## Adversarial reviews

When the pack has a `## Status review` or `## Codebase review` section,
answer every numbered finding in `statusReviewAnswers`, keyed by `review`
(step id) and `finding` (number): `upheld` when it stands — correct the plan
or status — and `dismissed` with the evidence refuting it.
{% include 'outcome/verdict' %}

## This turn

- turn: `{{turn}}`
- iteration: `{{iteration}}`
- intent: `{{intent_path}}`
- plan: `{{plan_path}}` (edit this file)
- goal checkout: `{{checkout}}`{% include 'rules/multirepo-note' %}
- context pack: `{{pack_path}}`
- previous-launch digest: `{{digest_path}}` — empty on a first launch
- pending steers: `{{steers_index}}`
- outcome path: `{{outcome_path}}`
