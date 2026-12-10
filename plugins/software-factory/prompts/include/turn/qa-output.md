## Output

### Primary — acceptance verdict

- Tests you add for coverage live in `{{worktree}}`, within the task's scope.
- `qa.verdict`:
  - `accept`: done-when met and the work tested well enough to review; residual risk as a concern.
  - `changes`: send the work back with a finding; the author answers each by position. For missing coverage or a failed done-when, not taste.
  - `blocked` or `failed` status: a missing input or unacceptable work; name the cause and cite evidence.
    {%- if last_call == "true" %}
  - Last acceptance call: `changes` is not available. Accept with concerns, or return `blocked`/`failed` with the cause.
    {%- endif %}
- `qa.findings`: every blocking gap — file and line, why it fails, what would satisfy it. A gap outside the task's scope is a concern, not a finding.

### Secondary — outcome

{% include 'outcome/outcome' %}
