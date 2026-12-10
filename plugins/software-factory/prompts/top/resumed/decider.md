{%- comment -%}scope: turn{%- endcomment -%}Continuing this session, you decide one task's mechanical signal.

{% include 'decider/body' %}

{% include 'output/decider' %}

## This turn

- task: `{{task_path}}`
- worktree: `{{worktree}}` — {% include 'rules/worktree-git' %}{% include 'rules/repo-worktrees' %}
- branch range: `{{base_hash}}..{{head_hash}}` — every task-branch commit
- findings: `{{findings}}` — last acceptance or red-check handoff; none when empty
- prior findings: `{{prior_findings}}` — the last review's numbered summary and concerns; empty before any review
- checks: `{{checks_result}}`
- checks tree: `{{checks_tree}}`
- checks log: `{{checks_log}}`
