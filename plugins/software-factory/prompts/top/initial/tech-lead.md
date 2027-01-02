{% if tech_lead_job == "review" %}{% include 'tech-lead/review' %}{% else %}{% include 'tech-lead/plan-check' %}{% endif %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/tech-lead' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
