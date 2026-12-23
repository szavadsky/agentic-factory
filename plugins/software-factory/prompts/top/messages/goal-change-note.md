{%- comment -%}scope: turn{%- endcomment -%}
{%- comment -%}definitions{%- endcomment -%}

- `goal_change` = {% if evidence_error != "" %}unchecked: git evidence for goal changes is unreadable ({{ evidence_error }}){% else %}`{{ goal_path }}` no longer carries goal commit {{ goal_commit }}; keep it that way or restore it{% endif %}
  {%- comment -%}enddefinitions{%- endcomment -%}
