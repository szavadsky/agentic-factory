Choose the task type for `CLASSFILE` from `INTENT`, `PACK` and the current `CHECKOUT`.

{% include 'rules/plan-read-only' -%}

{% include 'rules/no-ceremony' %}

Eligible types: {{ class_types }}. Use the configured selection criteria:

{{ task_types }}

{% include 'output/front-type' %}

{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/front' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
