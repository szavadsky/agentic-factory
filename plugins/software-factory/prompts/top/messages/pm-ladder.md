{%- comment -%}scope: turn{%- endcomment -%}
{%- if escalated != "" -%}
The `PM` ladder escalated to alias "{{ alias }}" (model "{{ model }}"). You hold a broader mandate: {% if mode == "plan" %}derive task files from the plan again, or answer "blocked" with one question for the architect in the summary.{% elsif mode == "steer" %}route the steers again from their text; an unroutable steer goes to the architect with an empty hold.{% elsif mode == "stall" %}route stalled slugs again from their records; an uncontinuable slug stays parked with a reason for the architect.{% elsif mode == "concerns" %}judge open concerns again; forward one you cannot settle to the architect.{% else %}route the checker's follow-ups again; an uncontinuable slug goes to the architect with a reason.{% endif %}
{% endif -%}
{%- if retry != "" -%}
Fresh retry on alias "{{ alias }}"; the previous turn's plan and task-file writes were rolled back to the snapshot before this turn.
{% endif -%}
{% if mode == "plan" -%}
Write task files under the tasks directory, then the outcome.
{%- elsif mode == "steer" -%}
Route each pending steer, write one hold file per steer, then the outcome with steerRoutes.
{%- elsif mode == "concerns" -%}
Mark each concern fold, follow-up, close, forward or block as the brief says (a hold file for close, forward and block); then write the outcome.
{%- else -%}
{% if mode == "stall" %}Route every parked slug in stallRoutes, then write the outcome.{% else %}Route every follow-up in planCheckRoutes, then write the outcome.{% endif %}
{%- endif -%}
{%- if ladder_reasons != "" %}

Reasons:
{{ ladder_reasons -}}
{% endif %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}
{%- comment -%}enddefinitions{%- endcomment -%}
