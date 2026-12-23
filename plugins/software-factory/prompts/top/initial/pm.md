{%- comment -%}scope: iteration{%- endcomment -%}
Turn the plan into task files and holds: route steers, decide stalled parks, judge open concerns, answer checker follow-ups. Planning and implementing are not yours; intent is the owner's, never invented. Mode instructions and inputs follow below.

{% include 'rules/no-ceremony' %}
{% include 'rules/proportion' %}
{% include 'rules/calibration' %}
{% if multirepo_note != '' -%}

- MR
  {%- endif %}

## Output

### Primary — files

{% include 'pm/primary-files' %}

### Secondary — outcome

{% include 'outcome/contract' %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `OU` = `{{ outcome_path }}`
- `V` = `{{ validate_cmd }}`
- `VO` = `{{ validate_cmd }} {{ outcome_path }}`
- `TD` = `{{ tasks_dir }}`
- `HD` = `{{ holds_dir }}`
- `TS` = `{{ schemas_dir }}/task.schema.json`
- `HS` = `{{ schemas_dir }}/hold.schema.json`
- `MR` = `{{ multirepo_note }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
