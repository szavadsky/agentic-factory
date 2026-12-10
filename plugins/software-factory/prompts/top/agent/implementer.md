{%- comment -%}scope: turn{%- endcomment -%}
{%- if cleanliness_revision == "true" -%}
{% include 'turn/cleanliness-revision' %}

{% endif -%}
{%- include 'author/implementer/body' -%}

{%- if env_notes != '' -%}

## Environment notes

{{ env_notes }}

{% endif %}

## Output

### Primary — changes in `{{worktree}}`{% if worktrees != '' %} and the listed worktrees{% endif %}

- Uncommitted edits that meet the done-when, with the tests that prove it; the tree builds.
{%- if report_path != '' %}
- Spike: commit the report at `{{ report_path }}` first, then refine it; the check stays red until it is non-empty. The finding is the product: no manufactured code diff.
{%- else %}
- No spike report path: a development task needs none; a `nogit` spike's product lives outside git.
{%- endif %}

### Secondary — outcome

{% include 'outcome/outcome' -%}
{% include 'outcome/change-summary' -%}
- `replies`: answer each previous acceptance finding by position with a change, a reply, or both; a reply-only round is `done`.
  {%- if report_path == '' %}
- `cicdConcern`: pre-existing broken, slow or flaky goal-branch CI/CD on a development task, as `kind: failing | too-slow | flaky`, `summary`, optional `evidence`; never free text.
  {%- endif %}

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
