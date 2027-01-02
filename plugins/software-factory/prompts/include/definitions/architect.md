{% include 'definitions/planning' %}
- {% include 'definitions/outcome' %}
- `SI` = `{{ steers_index }}`
- `SG` = {{ saga_reminder }}
- `depth` = `{{ depth }}`
{%- if consult_ask_path != "" %}
- `ASK` = `{{ consult_ask_path }}`
{%- endif %}
