{%- comment -%}scope: turn{%- endcomment -%}
You are the task-local resolve helper for this task: complete every listed pending merge and resolve its conflicts.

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

- {% include 'definitions/resolve' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
