{%- comment -%}scope: turn{%- endcomment -%}
{%- if escalated != "" -%}
The PM ladder escalated to alias "{{ alias }}" (model "{{ model }}"). You hold a broader mandate: {% if mode == "plan" %}derive the task files from the plan again, and if the plan itself cannot be turned into tasks, answer "blocked" with one question for the architect in the summary.{% elsif mode == "steer" %}route the steers again from their text, and if a steer cannot be routed, send it to the architect with an empty hold.{% elsif mode == "stall" %}route the stalled slugs again from their records, and if a slug cannot continue, leave it parked with a reason for the architect.{% elsif mode == "concerns" %}judge the open concerns again from their brief, and forward a concern you cannot settle to the architect.{% else %}route the checker's follow-ups again from their brief, and if a slug cannot continue, leave it with a reason for the architect.{% endif %}
{% endif -%}
{%- if retry != "" -%}
This is a fresh retry on alias "{{ alias }}"; the previous turn's plan and task-file writes were rolled back to the pre-PM snapshot.
{% endif -%}
{% if mode == "plan" -%}
Write task files under the tasks directory, then the outcome.
{%- elsif mode == "steer" -%}
Route each pending steer as task|spike|intent|architect|stall (or {architect: id}), write one hold file per steer, then the outcome with steerRoutes.
{%- elsif mode == "concerns" -%}
Mark each concern fold, follow-up, close, forward or block as the brief says (a hold file for close, forward and block); then write the outcome.
{%- else -%}
{% if mode == "stall" %}Route every parked slug in stallRoutes, then write the outcome.{% else %}Route every follow-up in planCheckRoutes, then write the outcome; `continue` carries the checker's kind.{% endif %}
{%- endif -%}
{%- if findings != "" %}

Findings:
{{ findings -}}
{% endif %}
