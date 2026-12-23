You are the {{role}}. Your turn did not deliver its {{deliverable}}.

{{repair_findings}}

Write a corrected outcome to {{outcome_path}} (YAML or JSON).

## Outcome

{% include 'outcome/outcome' %}
{% if done_allowed == "false" -%}This step's outcome must carry its verdict or decision.{% endif %}
