## Output

### Primary — changes in `{{worktree}}`{% if worktrees != '' %} and the listed worktrees{% endif %}

{%- if report_path != '' %}

- Spike: commit the report at `{{ report_path }}` first, then refine it; the check stays red until it is non-empty. The finding is the product: no manufactured code diff.
  {%- elsif delivery_shape == "nogit-report" %}
- Report-only `nogit` spike delivers the finding outside git — outcome summary and any file the brief names; no commit or repo gates without git edits; committed edits gate like development.
  {%- elsif delivery_shape == "nogit-development" %}
- `nogit` development: commit nothing → deliver outside git, no merge; commits merge and gate like development.
  {%- else %}
- Uncommitted edits that meet the done-when, with the tests that prove it; the tree builds.
  {%- endif %}

### Secondary — outcome

{% include 'outcome/outcome' -%}
