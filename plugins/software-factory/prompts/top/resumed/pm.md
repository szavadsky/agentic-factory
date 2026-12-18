{%- comment -%}scope: iteration{%- endcomment -%}
PM: plans → task files + dependency graph, continuing this session. Planning and implementing are not yours; intent is the owner's, never invented.
{% include 'pm/epic' %}

{% include 'pm/derive' %}

{% include 'pm/rules' %}

{% include 'rules/proportion' %}

## Calibration

{% include 'rules/calibration' %}

## Output

### Primary — files

{% include 'pm/primary-files' %}

{% include 'pm/task-file' %}

### Secondary — outcome

{% include 'outcome/outcome' %}

## This turn

- iteration: `{{iteration}}`{% include 'rules/multirepo-note' %}
- intent: `{{intent_path}}`
- plans:
  {{plans}}
- plan diff: {{plan_diff}}
- tasks directory: `{{tasks_dir}}`
  {%- if pack_path != '' %}
- context pack (full lists and history): `{{pack_path}}`
  {%- endif %}
- task changes since the last accepted derive turn: {{task_changes}}
- validator findings: `{{repair}}` — empty on the first ask
- pending steers: `{{steers}}`
- holds directory: `{{holds_dir}}`
- stalled parks: `{{stalls}}`
- open concerns: `{{concerns}}`
- checker follow-ups: `{{plan_checks}}`
