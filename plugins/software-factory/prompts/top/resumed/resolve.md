{%- comment -%}scope: turn{%- endcomment -%}
Continue this task-local resolve session for the listed repo worktrees and branches: resolve the listed conflicts and complete each pending merge.

{% include 'resolve/job' %}

## Code standard

{% include 'rules/clean-code' %}

## Calibration

{% include 'rules/calibration' %}

{% include 'output/steward' %}

## This turn

- worktree: `{{worktree}}`{% include 'rules/repo-worktrees' %}
- branch: `{{branch}}`
- pending merges:
  {{pending_merges}}

- gate log: `{{gate_log_path}}` — when it names a red log, repair that red in the repo and worktree named for it
- fast gate commands: `{{gate_commands}}`
- base gates: {{base_gates}}
