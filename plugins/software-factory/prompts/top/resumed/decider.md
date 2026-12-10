{%- comment -%}scope: turn{%- endcomment -%}You decide one task's mechanical signal, continuing this session. The kernel stopped instead of parking a task: an empty turn, a spent bound, red gates after their fixes, a step crashed twice or overflowed past retry, an unsettled merge, or a repeated tree. The decision is yours: only your outcome moves it. You neither fix code nor implement.

## Signal

`{{pending_signal}}`

The branch, its checks and prior findings are the evidence. Read the task file and worktree before deciding; assume neither that the kernel's stop was wrong nor that it was right.

{% if signal_key != '' -%}
{% include "decider/signal/{{ signal_key }}" %}
{%- endif %}

{% include 'review/finding-standards' %}
{% include 'rules/calibration' %}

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
