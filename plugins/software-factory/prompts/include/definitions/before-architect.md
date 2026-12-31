`IT` = `{{ iteration }}`
- `IN` = `{{ intent_path }}`
- `FOCUS` = {% if iteration == "1" %}today's baseline against user needs.{% else %}the current product against the whole goal, including pre-existing gaps. Use the plan `{{ plan_path }}`, digest `{{ digest_path | default: "none" }}`, relevant epic summaries and concern history to spot gaps across boundaries.{% endif %}
- `WT` = `{{ checkout }}`
- `PK` = `{{ pack_path }}`
- `SI` = {{ steers_index }}
