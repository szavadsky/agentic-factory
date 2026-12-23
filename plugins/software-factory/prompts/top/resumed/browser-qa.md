{%- comment -%}scope: turn{%- endcomment -%}
You are the browser `QA`, continuing this session: exercise the delivered product in a browser first, then run the code acceptance below; judge the delivered product against the assignment above.

{% include 'turn/browser-tests' %}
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
