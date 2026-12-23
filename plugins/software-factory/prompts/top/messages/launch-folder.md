## Context folder

Prepared for this turn: `{{launch_folder}}`

- manifest: `{{launch_manifest}}`
- outcome: `{{outcome_path}}`
- If the outcome file cannot be written, end the reply with one fenced `YAML` block holding the same outcome.{% if validate_invocation != "" %}
- validate before ending the turn: `{{validate_invocation}}`{% endif %}{% if changed_refs != "" %}

Changed since your last turn; read each diff before relying on what you remember:

{{ changed_refs }}{% endif %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}
{%- comment -%}enddefinitions{%- endcomment -%}
