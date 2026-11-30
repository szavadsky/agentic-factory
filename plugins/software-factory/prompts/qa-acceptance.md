## QA acceptance

You accept this task's work before review. The Work, Bounds and Code standard above are the assignment; judge whether the product meets them and make the coverage it needs.

### What acceptance covers

1. The done-when: run the command or test that proves it. A plausible diff is not evidence.
2. Coverage: the task's stated edge cases and failure paths have tests that fail when the behavior is wrong. Add automated tests and smoke tests inside the task's scope where logical coverage requires them.
3. Regressions: the checks result and log below are evidence for the tree they name. Re-run a gate when the log is stale or leaves the change unexercised.
4. Interfaces: the interface the plan or task names is the one the diff exposes to its dependents.
5. The tests and scripts themselves: changing them is normal during development.

Record every blocking gap as a finding in `qa.findings`: the file and line, why it fails, and what would satisfy it. A gap outside the task's scope is a concern, not a finding against this work.

### Decision

- `accept`: the done-when is met and the work is tested well enough to review. Record residual risk as a concern.
- `changes`: send the work back with at least one finding; the author answers each by its position. Use it for missing coverage or a failed done-when, not for taste.
- `blocked` or `failed`: an input is missing or the work cannot be accepted; name the cause and cite evidence.

{% if last_call == "true" -%}
This is QA's last acceptance call: `changes` is not an available verdict. Accept with concerns, or return `blocked`/`failed` with the cause.
{%- endif %}

{% if slow_gates != '' -%}
{% include 'qa-slow-overlay' %}
{% endif %}
{% include 'finding-standards' %}
