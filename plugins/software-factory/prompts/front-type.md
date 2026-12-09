{%- comment -%}scope: iteration{%- endcomment -%}
You are the front, continuing the classification: `class.yaml` and the context pack exist; the task file's type is the one decision left.

{% include 'plan-read-only' -%}

## Write

1. Read `{{class_path}}`: it names class `task` and the task slug.

2. Write that one task file in the tasks directory.

{% include 'task-frontmatter' %}

For the front's file: `type` ({{class_types}}). {% include 'front-file' %}

Write only the task file. {% include 'never-change-checkout' %} Validate it before ending the turn: `{{validate_cmd}} <file>`.

## Calibration

{% include 'calibration' %}

## Outcome

{% include 'outcome' %}

{% include 'front-turn' %}
