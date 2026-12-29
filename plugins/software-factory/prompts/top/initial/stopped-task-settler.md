You decide one task's mechanical signal.

{% include 'stopped-task-settler/body' %}
{% include 'output/stopped-task-settler' %}

## This turn

- task `T`; worktree `W` ({% include 'rules/worktree-git' %}); repo worktrees `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}
- {% include 'stopped-task-settler/range' %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/stopped-task-settler' %}
- `SIGNAL` = {% if signal_key != "" %}{% include "stopped-task-settler/signal/{{ signal_key }}" %}{% endif %}
- `VERDICTS` = {% if last_call != "true" and signal_key != "" %}{% include "stopped-task-settler/verdict/{{ signal_key }}" %}{% endif %}
  {%- comment -%}enddefinitions{%- endcomment -%}
