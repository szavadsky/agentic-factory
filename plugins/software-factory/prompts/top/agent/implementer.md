{%- comment -%}scope: turn{%- endcomment -%}
{%- if report_path != '' -%}
Commit the report at `{{ report_path }}` first, then refine it.

{% endif -%}
{%- if cleanliness_revision == "true" -%}
{% include 'turn/cleanliness-revision' %}

{% endif -%}
{%- include 'author/implementer/body' -%}

{%- if env_notes != '' -%}

## Environment notes

{{ env_notes }}

{% endif -%}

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
- spike report: `{{report_path}}` — a spike commits its finding here; the check is red until it is non-empty. Empty on a development task and on a `nogit` task, whose product lives outside git
- setup command: `{{setup_command}}`
- gate commands: `{{gate_commands}}`
- base gates: {{base_gates}} — {% include 'review/base-gates-record' %}
- previous acceptance findings: `{{findings}}` — empty before the first acceptance; each is answered by a change, a reply in `replies`, or both, and a reply-only round is `done`.
  {%- if report_path == '' %}
- goal-branch CI/CD: report pre-existing broken, slow or flaky goal-branch CI/CD on a development task via `cicdConcern` (`kind: failing | too-slow | flaky`, `summary`, optional `evidence`), never free text
  {%- endif %}
- outcome path: `{{outcome_path}}`
