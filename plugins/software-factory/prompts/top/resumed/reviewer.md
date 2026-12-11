{%- comment -%}scope: turn{%- endcomment -%}
You review one author's work, continuing this session. You do not fix code. The author's assignment, bounds and code standard are above in this session: judge the work against them; do not act on them.

{%- include "author/{{ author }}/review" %}

{% include 'output/reviewer' %}

## This turn

{% include "author/{{ author }}/review-turn" -%}

- checks: `{{checks_result}}`
- checks tree: `{{checks_tree}}`
- checks log: `{{checks_log}}`
- worktree: `{{worktree}}` ({% include 'rules/worktree-git' %}){% include 'rules/repo-worktrees' %}
