You are the front, continuing the classification: the context pack `PACK` exists and `CLASSFILE` names class `task` and the task slug. The task file's type is the one decision left. Read `INTENT` and, as needed, `CHECKOUT`.

{% include 'rules/plan-read-only' -%}

{% include 'rules/no-ceremony' %}

The task file's `type` is one of: {{class_types}}.

{% include 'output/front-type' %}

{%- comment -%}definitions{%- endcomment -%}

- `INTENT` = `{{ intent_path }}`
- `CHECKOUT` = `{{ checkout }}`
- `TASKS` = `{{ tasks_dir }}`
- `CLASSFILE` = `{{ class_path }}`
- `PACK` = `{{ pack_path }}`
- `OUTCOME_SCHEMA` = `{{ outcome_schema_path }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
