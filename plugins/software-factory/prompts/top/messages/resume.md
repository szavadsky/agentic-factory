{%- comment -%}scope: turn{%- endcomment -%}{% if branch != "" %}

- branch: `{{ branch }}`
  {% endif %}
  {% if reason == "trivial" %}
- resume: this turn continues your front session; your tools run in `{{ session_cwd }}`, not the worktree. Do all work under the absolute worktree path `{{ worktree }}`{% if worktrees != '' %}, and in these repository worktrees:{{worktrees}}{% endif %} — relative paths land in the session directory, outside your assignment. Work only in {% if worktrees == '' %}the worktree{% else %}the listed worktrees{% endif %}.
  {% else %}
- resume: assess status first, keep going
  {% endif %}
  {% if remedy == "redirect-output" %}
- the previous turn crashed because command output streamed into the harness past its limit: run every long command with output redirected to a file (`cmd > out.log 2>&1`) and poll that file's tail; never `wait` on a job whose output streams.
  {% endif %}
  {%- comment -%}definitions{%- endcomment -%}
  {%- comment -%}enddefinitions{%- endcomment -%}
