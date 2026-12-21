## Output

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
