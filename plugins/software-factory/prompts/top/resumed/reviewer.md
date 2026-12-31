Reassess the current result against the task and prior findings. Keep code read-only.

{% include "author/{{ author }}/review" %}
{% include 'output/reviewer' %}

## This turn

{% include "author/{{ author }}/review-turn" -%}

- worktree: `W`; repo worktrees: `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}

{% addendum %}

{% comment -%}definitions{%- endcomment -%}

- {% include 'definitions/reviewer' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
