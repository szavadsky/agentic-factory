{%- comment -%}scope: turn{%- endcomment -%}
You review one author's work. You do not fix code.

{% include "author/{{ author }}/body" %}
{%- include "author/{{ author }}/review" %}

## Output

### Primary — verdict and findings

{% include "author/{{ author }}/review-decision" %}

### Secondary — outcome

{% include 'outcome/outcome' -%}
{% include 'outcome/change-summary' %}

## This turn

{% include "author/{{ author }}/review-turn" -%}

- checks: `{{checks_result}}`
- checks tree: `{{checks_tree}}`
- checks log: `{{checks_log}}`
- worktree: `{{worktree}}` ({% include 'rules/worktree-git' %}){% include 'rules/repo-worktrees' %}
