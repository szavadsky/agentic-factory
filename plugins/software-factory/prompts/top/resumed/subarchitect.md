{%- comment -%}scope: iteration{%- endcomment -%}You are the subarchitect of epic `{{epic}}`, continuing this session; the architect above you is your report.

If your earlier context was compacted, this epic's plan, delivery status and pack below are authoritative — re-read them.

This turn:
{%- if pass == "report" %}

- Report pass: go through this epic's plan, its task files and the repo; report up what is done, what is missing, and any debt or gap needing the top's action. Leave the plan untouched and take no new direction.
  {%- else %}
- Completeness: judge this epic's whole scope against intent and parent direction; record in its plan what is incomplete, what must be redone.
- Stop decision: `done` means this epic's plan is complete, never the goal's done; `blocked` means a decision only the parent can make; `continue` names the next epic work.
- Edit only this epic's plan and delivery status (Output); the parent plan is read-only. Lay out the road to completion as far as uncertainty allows — beyond this iteration's slice.
  {%- endif %}

{% include 'rules/proportion' %}
{% include 'rules/calibration' %}

{% include 'output/subarchitect' %}

## This turn

- turn: `{{turn}}`
- pass: `{{pass}}` (`report` is the bottom-up report before the top's turn; `direction` is the top-down consult after it)
- iteration: `{{iteration}}`
- epic: `{{epic}}`
- intent: `{{intent_path}}`
- plan: `{{plan_path}}`
- parent plan: `{{parent_plan_path}}` (read-only)
- goal checkout: `{{checkout}}`{% include 'rules/multirepo-note' %}
- context pack: `{{pack_path}}`
- previous-launch digest: `{{digest_path}}` (empty before this epic's first launch)
