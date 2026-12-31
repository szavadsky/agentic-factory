Recheck the browser result against `T` and the prior findings.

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
