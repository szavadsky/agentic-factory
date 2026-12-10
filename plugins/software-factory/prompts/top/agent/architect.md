{%- comment -%}scope: iteration{%- endcomment -%}{% include 'architect/assignment' %}
{% include 'architect/goal' %}
{% include 'author/architect/body' %}

{{ saga_reminder }}## Output

### Primary

#### Plan `{{plan_path}}`

On a new scope's first turn (`turn` = `first`) create it if missing.

{% include 'architect/plan-format' %}
{%- if depth == "2" %}
**Architect register** — `## Architect register` in `plan.md`, one bullet per epic:

```markdown
- epic `auth` | architect `subarchitect` | plan `epics/auth.md` | scope `src/auth/**` | opened i7 | active
- epic `billing` | architect `main` | plan `plan.md` | scope `src/billing/**` | opened i8 | active
```

- A row may end `| after `<epic>,…``: those epics run first; absent is bottom.
- `opened i<N>` = iteration first seen; close with `closed i<N>: <reason>` only when no non-terminal task remains; closed names never reopen.
{%- endif %}

#### Delivery status `delivery-status.md` beside the plan

{% include 'architect/delivery-status' %}

### Secondary — outcome

{% include 'outcome/outcome' -%}
- `summary`: the goal's paragraph in the iteration summary.
- `decision`: `done`, `blocked` or `continue`, per the stop decision; `continue` names the next thing worth dispatching.
- `steerAnswers`: one `{steer, answer}` entry per pending steer, citing its id; silence is not an answer.
- `planReviewMarks`: in `## Plan review`, mark every numbered finding. {% include 'architect/plan-review-marks' -%}
- `statusReviewAnswers`: when the pack has a `## Status review` or `## Codebase review` section, answer every numbered finding, keyed by `review` (step id) and `finding` (number): `upheld` when it stands — correct the plan or status — or `dismissed` with the evidence refuting it.
  {%- if depth == "2" %}
- `epicConsults`: the subarchitect-owned epics needing new direction in the top-down pass after your turn; an epic left out keeps its plan. Omit the field to consult all active epics.
  {%- endif %}

## This turn

- turn: `{{turn}}`
- iteration: `{{iteration}}`
- intent: `{{intent_path}}`
- plan: `{{plan_path}}`
- goal checkout: `{{checkout}}`{% include 'rules/multirepo-note' %}
- context pack: `{{pack_path}}`
- previous-launch digest: `{{digest_path}}` — empty on a first launch
- pending steers: `{{steers_index}}`
