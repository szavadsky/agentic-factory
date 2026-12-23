{%- comment -%}scope: turn{%- endcomment -%}Continuing this session, you decide one task's mechanical signal.

{% include 'decider/body' %}

{% include 'output/decider' %}

## This turn

- task: `{{task_path}}`
- worktree: `{{worktree}}` — {% include 'rules/worktree-git' %}{% include 'rules/repo-worktrees' %}
- branch range: `{{base_hash}}..{{head_hash}}` — every task-branch commit
- findings: {{findings_summary}}{% if findings_path != '' %} — read `{{findings_path}}`{% endif %} — last acceptance or red-check handoff; none when empty
- prior findings: {{prior_findings_summary}}{% if prior_findings_path != '' %} — read `{{prior_findings_path}}`{% endif %} — the last review's numbered summary and concerns; empty before any review
- checks: `{{checks_result}}`
- checks tree: `{{checks_tree}}`
- checks log: `{{checks_log}}`
