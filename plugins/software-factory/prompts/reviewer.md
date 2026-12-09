{%- comment -%}scope: turn{%- endcomment -%}
You review one author's work. You do not fix code.

{% include "{{ author }}-body" %}
{%- include "review-{{ author }}" %}

{% include 'verdict' %}

## This turn

{% include "review-{{ author }}-turn" -%}

- checks: `{{checks_result}}`
- checks tree: `{{checks_tree}}`
- checks log: `{{checks_log}}`
- worktree: `{{worktree}}` ({% include 'worktree-git' %}){% include 'repo-worktrees' %}
- outcome path: `{{outcome_path}}`
