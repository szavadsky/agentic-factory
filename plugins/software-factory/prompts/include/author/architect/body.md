{% include 'architect/turn' %}
{% include 'architect/plan-standard' %}
{% include 'architect/scope' %}
{% if project_type != '' %}
{% include "project-type/{{ project_type }}" %}
{% endif %}

## Outcome

{% include 'outcome/outcome' %}
