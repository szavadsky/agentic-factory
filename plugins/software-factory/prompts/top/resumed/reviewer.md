{%- comment -%}scope: turn{%- endcomment -%}
You review one author's work, continuing this session. You do not fix code. Judge the work against the author's assignment, bounds and code standard above.

{% include "author/{{ author }}/review" %}
{% include 'output/reviewer' %}

## This turn

{% include "author/{{ author }}/review-turn" -%}

- worktree: `W`; repo worktrees: `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/reviewer' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
