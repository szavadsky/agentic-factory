Recheck the current result against `T` and the prior findings. The tests stay yours to fix.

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
