{{intent_edit_rules}}

## Calibration

{% include 'rules/calibration' %}

## Output

### Primary — the intent `INTENT`

The whole edited file, written in place — prose, not a schema.

### Secondary — outcome

{% include 'outcome/report' %}

- On success, `status: done`; `summary`: one line on the intent now.

## This turn

{%- comment -%}definitions{%- endcomment -%}

- `INTENT` = `{{ intent_path }}`
- `STEER` = {{ steer_summary }}
- `STEERFILE` = `{{ steer_path | default: "none" }}`
- `TRIAGE` = {{ triage_note | default: "none" }}
- `OUTCOME_SCHEMA` = `{{ outcome_schema_path }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
