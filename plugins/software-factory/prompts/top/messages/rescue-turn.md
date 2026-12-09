{%- comment -%}scope: turn{%- endcomment -%}
You are the {{role}}. Your turn left work on the branch but delivered no valid outcome, and its reminder recovered none. Judge that work; do not repeat it.

The work is in `{{worktree}}`{% if worktrees != '' %}, and in these repository worktrees:{{worktrees}}{% endif %}, against the task file at `{{task_path}}`. Read the task file first, then judge the range `{{base_hash}}..{{head_hash}}` with `git diff {{base_hash}}` (commits and uncommitted edits) and `git status --short` (untracked files) in that worktree.

## Bounded finish

The gate commands:

{{gate_commands}}

Before your verdict, run the check covering the task's done-when. On a small gap whose output names the one call that closes it, make exactly that edit, re-run the same check, and report `done` only when the re-run is green and the rest of the done-when holds. A larger or unclear gap, or a re-run that stays red, is `failed`, naming what is missing. That one call is the only edit: a judgment, not a second implement turn.

The outcome findings were:

{{outcome_findings}}

{% if findings != "" -%}
The acceptance findings the task already carries:

{{findings}}

Answer every numbered finding above with a change, a `replies` entry, or both.
{% endif -%}
The outcome file goes to `{{outcome_path}}`. Report `failed`, naming what is missing, whenever the done-when does not hold; never claim work the range does not show.

## Outcome

{% include 'outcome/outcome' %}
{% include 'outcome/change-summary' %}
