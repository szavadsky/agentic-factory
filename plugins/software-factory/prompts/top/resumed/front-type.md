{%- comment -%}scope: iteration{%- endcomment -%}
You are the front, continuing the classification in this session: `class.yaml` and the context pack are already there, and deciding the task file's type is all that remains. `{{class_path}}` names class `task` and the task slug.

{% include 'rules/plan-read-only' -%}

## Calibration

{% include 'rules/calibration' %}

{% include 'output/front-type' %}
