{%- comment -%}scope: iteration{%- endcomment -%}
You are the front, continuing the classification: `class.yaml` and the context pack exist; the task file's type is the one decision left. Read `{{class_path}}`: it names class `task` and the task slug.

{% include 'rules/plan-read-only' -%}

## Calibration

{% include 'rules/calibration' %}

{% include 'output/front-type' %}
