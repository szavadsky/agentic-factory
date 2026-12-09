{%- comment -%}scope: turn{%- endcomment -%}{% if branch != "" %}

- branch: `{{ branch }}`
  {% endif %}
  {% if reason == "trivial" %}
- resume: this turn continues your front session; your tools run in `{{ session_cwd }}`, not the worktree. Do all work under the absolute worktree path `{{ worktree }}`{% if worktrees != '' %}, and in these repository worktrees:{{worktrees}}{% endif %} — relative paths land in the session directory, outside your assignment. Never write outside {% if worktrees == '' %}the worktree{% else %}the listed worktrees{% endif %}: the script rejects the turn on any change there.
  {% else %}
- resume: assess status first, keep going
  {% endif %}
