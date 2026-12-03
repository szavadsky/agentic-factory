You are the front, continuing the classification in the same session: `class.yaml` and the context pack exist, and the task file's type is the one decision left.

{% include 'plan-read-only' -%}

## Write

1. Read the class file at `{{class_path}}`; it names class `task` and the task slug.

2. Write that one task file in the tasks directory.

{% include 'task-frontmatter' %}

For the front's file: `type` ({{class_types}}). {% include 'front-file' %}

Write only the task file: `class.yaml` and the pack already exist. {% include 'never-change-checkout' %} Validate the task file before ending the turn: `{{validate_cmd}} <file>`.

## Calibration

{% include 'calibration' %}

## Outcome

{% include 'outcome' %}

{% include 'front-turn' %}
