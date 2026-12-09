{% include 'architect-turn' %}
{% include 'plan-standard' %}
{% include 'architect-scope' %}
{% if project_type != '' %}
{% include "architect-{{ project_type }}" %}
{% endif %}

## Outcome

{% include 'outcome' %}
