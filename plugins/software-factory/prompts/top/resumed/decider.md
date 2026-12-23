{%- comment -%}scope: turn{%- endcomment -%}
Continuing this session, you decide one task's mechanical signal.

{% include 'decider/body' %}
{% include 'output/decider' %}
{% if signal_key != "" %}
{% include "decider/signal/{{ signal_key }}" %}
{% endif %}
{% if last_call != "true" and signal_key != "" %}
{% include "decider/verdict/{{ signal_key }}" %}
{% endif %}

## This turn

- task `T`; worktree `W` ({% include 'rules/worktree-git' %}); repo worktrees `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}
- {% include 'decider/range' %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/decider' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
