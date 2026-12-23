{%- comment -%}scope: turn{%- endcomment -%}
Continue this task-local resolve session for the listed repo worktrees and branches: resolve the listed conflicts and complete each pending merge.

{% include 'resolve/job' %}
{% include 'rules/clean-code' %}
{% include 'rules/calibration' %}
{% include 'output/steward' %}

## This turn

- worktree `W` ({% include 'rules/worktree-git' %}); repo worktrees `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}
- branch `BR`; pending merges: `MG`
- gate log `GL` — a named red log: repair it in the repo and worktree named for it; fast gate commands:
  {{ gate_commands }}
- base gates `BG`

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `W` = `{{ worktree }}`
- `WS` = {{ worktrees }}
- `BR` = `{{ branch }}`
- `MG` = {{ pending_merges }}
- `GL` = `{{ gate_log_path }}`
- `BG` = {{ base_gates }}
- `OU` = `{{ outcome_path }}`
- `EX` = `{{ outcome_example_path }}`
- `V` = `{{ validate_cmd }}`
  {%- comment -%}enddefinitions{%- endcomment -%}
