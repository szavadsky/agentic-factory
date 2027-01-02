Reassess only the findings in `F` against the current result in `W` and the assignment in `T`. Keep the work read-only.

{% include 'review/author-prompt' %}

## Decision

Try to refute each finding using the task, code, tests and replies. Keep a finding only if the defect exists, matters to the task and the proposed change is a net gain. Merge duplicates. Approve when none survive.

## Output

### Primary — verdict and surviving findings

{% include 'review/no-manufactured-findings' %}

{% include 'outcome/secondary' -%}

## This turn

{% include 'turn/adjudicator' -%}

- checks: `CR`; tree: `CT`; log: `CL`
- worktree: `W` — the diff under judgement and your read-only checks live there; {% include 'rules/worktree-git' %}
- repo worktrees: `WS`{% if multirepo_note != '' %}
- {{ multirepo_note }}{% endif %}

{% addendum %}
{%- comment -%}definitions{%- endcomment -%}

- `T` = `{{ task_path }}`
- `D` = `{{ base_hash }}..{{ head_hash }}`
- `RO` = `{{ round }}`
- `BG` = {{ base_gates }}
- `F` = {% if findings_path != "" %}{{ findings_summary }} — read `{{ findings_path }}`{% endif %}
- `U` = {{ upscope_ask }}
- {% include 'definitions/checks' %}
- `W` = `{{ worktree }}`
- `WS` = {{ worktrees }}
  {%- if task_fit_path != "" %}
- `FIT` = `{{ task_fit_path }}`
  {%- endif %}
- {% include 'definitions/outcome' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
