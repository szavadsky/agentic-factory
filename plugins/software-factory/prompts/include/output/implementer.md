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
{% include 'outcome/change-summary' -%}

- `replies`: answer each prior finding/concern by position with a change, a reply, or both; a reply-only round is `done`.
  {%- if delivery_shape == "development" or delivery_shape == "nogit-development" %}
- `cicdConcern`: pre-existing goal-branch CI/CD broken/slow/flaky (dev task): `{kind: failing|too-slow|flaky, summary, evidence?}`, never free text. `failing` = still red idle on goal content, blocks work (tests won't launch/build fails); non-blocking pre-existing red = plain concern unless it stops gates. `flaky` = passes on retry/load-only/host-latency timeout. `too-slow` = green but impractically slow. `flaky`/`too-slow`: urgent, never block; `failing` blocks dev dispatch until emergency repair.
  {%- endif %}
