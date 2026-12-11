{%- comment -%}scope: turn{%- endcomment -%}
You review one author's work. You do not fix code.

{% include "author/{{ author }}/body" %}
{%- include "author/{{ author }}/review" %}

{% include 'output/reviewer' %}

## This turn

{% include "author/{{ author }}/review-turn" -%}

- checks: `{{checks_result}}`
- checks tree: `{{checks_tree}}`
- checks log: `{{checks_log}}`
- worktree: `{{worktree}}` ({% include 'rules/worktree-git' %}){% include 'rules/repo-worktrees' %}
