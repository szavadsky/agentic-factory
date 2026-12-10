{%- comment -%}scope: iteration{%- endcomment -%}
You are the front, continuing the classification: `class.yaml` and the context pack exist; the task file's type is the one decision left. Read `{{class_path}}`: it names class `task` and the task slug.

{% include 'rules/plan-read-only' -%}

## Calibration

{% include 'rules/calibration' %}

## Output

### Primary — that one task file in `{{tasks_dir}}`

Write only the task file and the outcome. {% include 'rules/never-change-checkout' %} Schema `{{ schemas_dir }}/task.schema.json`; validate it before ending the turn: `{{validate_cmd}} <file>`.

{% include 'rules/task-frontmatter' %}

For the front's file: `type` ({{class_types}}). {% include 'rules/front-file' %}

### Secondary — outcome

{% include 'outcome/outcome' %}

{% include 'turn/front' %}
