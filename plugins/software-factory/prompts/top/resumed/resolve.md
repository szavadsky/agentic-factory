{%- comment -%}scope: turn{%- endcomment -%}
Continue this task-local resolve session for the single branch and worktree below: resolve the listed conflicts and complete the pending merge.

{% include 'resolve/job' %}

## Code standard

{% include 'rules/clean-code' %}

## Calibration

{% include 'rules/calibration' %}

{% include 'output/steward' %}

## This turn

- worktree: `{{worktree}}`{% include 'rules/repo-worktrees' %}
- branch: `{{branch}}`
- integration head: `{{integration_head}}`
- conflicts: `{{conflicts}}`
- gate log: `{{gate_log_path}}` — when it names a red log, repair that red on this branch
- fast gate commands: `{{gate_commands}}`
- base gates: {{base_gates}}
