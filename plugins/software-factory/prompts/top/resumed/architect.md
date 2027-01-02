{% if consult == "brief" %}{% include 'architect/brief' %}{% else %}Reassess `PL` against `IN` and the current project. Update the direction and delivery status in place.

{% include 'architect/status' %}
{% include 'architect/ask' %}{% endif %}

{% addendum %}

{% comment -%}definitions{%- endcomment -%}

- {% include 'definitions/architect' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
