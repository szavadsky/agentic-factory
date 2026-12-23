{%- comment -%}scope: turn{%- endcomment -%}
You review one author's work. You do not fix code. The author's assignment, bounds and code standard follow.

{% include "author/{{ author }}/body" %}
{%- include "author/{{ author }}/review" %}
{% include 'output/reviewer' %}

## This turn

{% include "author/{{ author }}/review-turn" -%}

- worktree: `W` ({% include 'rules/worktree-git' %}); repo worktrees: `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- {% include 'definitions/reviewer' %}
- `project_type` = `{{ project_type }}`
- `TR` = `{{ tiers }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
