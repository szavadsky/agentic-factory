## Output

### Primary — verdict on the branch as it stands

{% if last_call == "true" -%}
Last call: no further change request is honored, and outcome validation refuses `changes`.

- `approve`: ship with concerns. Accept the branch; on `gates` it accepts the red or retries the landing once; a red after that parks. Record each accepted risk as a `debt` concern.
- `reject`: park; keep the branch.
- A `blocked` or `failed` status still parks; an `upscope` answers with a verdict.
  {%- else -%}
  Answer `status: done` with one `verdict`:

{% if signal_key != '' -%}
{% include "decider/verdict/{{ signal_key }}" %}
{%- endif %}
Record any risk you accept as a concern.

- `changes`: another turn is needed. Put the numbered ask in the summary. A `gates` signal grants a fresh fix budget; otherwise the next fix round, and one more call of that step for `change-requests-exhausted`. Never send a turn back without naming what changes.
- `reject`: the work must not continue or merge; the task parks for the PM and architect. Name the failing evidence in the summary.
- A `blocked`/`failed` status parks; an `upscope` continues the delivered part instead of parking it.
  {%- endif %}

On a task-checks `gates` signal: all reds covered non-`broken-by-task` → `approve`; any `broken-by-task`/uncovered → `changes`.

### Secondary — outcome

{% include 'outcome/outcome' %}
