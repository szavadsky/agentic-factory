Evaluate the current task result read-only. Use the following assignment as review criteria.

{% include "author/{{ author }}/body" %}
{%- include "author/{{ author }}/review" %}
{% include 'output/reviewer' %}

## This turn

{% include "author/{{ author }}/review-turn" -%}

- worktree: `W` ({% include 'rules/worktree-git' %}); repo worktrees: `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}

{% addendum %}

{% comment -%}definitions{%- endcomment -%}

- {% include 'definitions/reviewer' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
