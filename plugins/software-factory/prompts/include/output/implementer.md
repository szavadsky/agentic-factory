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
- `cicdConcern`: pre-existing goal-branch CI/CD broken/slow/flaky (dev task): `{kind: failing|too-slow|flaky, summary, evidence?}`, never free text. `failing` = still red idle on goal content, blocks work (tests won't launch/build fails); non-blocking pre-existing red = plain concern unless it stops gates. `flaky` = passes on retry/load-only/host-latency timeout. `too-slow` = green but impractically slow. `flaky`/`too-slow`: urgent, never block; `failing` blocks dev dispatch until emergency repair.
  {%- endif %}
