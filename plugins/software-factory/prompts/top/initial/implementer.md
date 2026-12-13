{%- comment -%}scope: turn{%- endcomment -%}
{%- if cleanliness_revision == "true" -%}
{% include 'turn/cleanliness-revision' %}

{% endif -%}
{%- include 'author/implementer/body' -%}

{%- if env_notes != '' -%}

## Environment notes

{{ env_notes }}

{% endif %}

{% include 'output/implementer' %}

## This turn

- task: `{{task_path}}`
- front pack: `{{front_pack}}` — read before the task when not empty
  {%- if upscope_ask != '' %}
- standalone upscope: {{upscope_ask}}
  {%- endif %}
  {%- if milestone_limits != '' %}
- milestone limits: {{milestone_limits}}
  {%- endif %}
  {%- if dep_findings != '' %}
- findings of the finished knowledge tasks this task depends on — pick the best approach or a synthesis; the milestone's `limits:` line above names when to return instead, soft per the contract above when a better solution within the goal exists (report the deviation as a concern):
  {{ dep_findings }}
  {%- endif %}
- worktree: `{{worktree}}`{{resume_note}}{% include 'rules/repo-worktrees' %}
- setup command: `{{setup_command}}`
- gate commands: `{{gate_commands}}`
- base gates: {{base_gates}} — {% include 'review/base-gates-record' %}
- previous acceptance findings: `{{findings}}` — empty before the first acceptance
  {% include 'turn/concern-carry' %}{% include 'turn/upscope-carry' %}
