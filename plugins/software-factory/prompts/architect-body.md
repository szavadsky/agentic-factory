{% include 'architect-turn' %}
{% include 'plan-standard' %}
{% include 'architect-scope' %}
{% if project_type != '' %}
{%- assign project_type_fragment = 'architect-' | append: project_type %}
{% include project_type_fragment %}
{% endif %}

## Outcome

{% include 'outcome' %}
