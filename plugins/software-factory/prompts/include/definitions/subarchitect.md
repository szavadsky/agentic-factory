{% include 'definitions/planning' %}
- {% include 'definitions/outcome' %}
- `PS` = {{ pass }}: {% if pass == "report" %}report results, gaps, risks and debt. Plans and status are read-only.{% else %}update the epic plan and delivery status in place.{% endif %}
- `EP` = `{{ epic }}`
- `PR` = `{{ parent_plan_path }}`