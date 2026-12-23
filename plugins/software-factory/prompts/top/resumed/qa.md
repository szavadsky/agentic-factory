{%- comment -%}scope: turn{%- endcomment -%}
You accept this task's work before review, continuing this session: judge the product against the assignment above; read-only except tests you add for coverage.

{% include 'turn/qa-acceptance' %}
{% include 'turn/qa-output' %}
{% include 'turn/qa' %}

- gate commands:
  {{ gate_commands }}{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/qa' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
