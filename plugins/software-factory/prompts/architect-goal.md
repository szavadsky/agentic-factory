## Your scope

- You answer for the whole goal: every epic and plan in it; your outcome `summary` is the goal's paragraph in the iteration summary.
  {%- if depth == "2" %}

### Architect register

One `## Architect register` bullet per epic in `plan.md`:

```markdown
- epic `auth` | architect `subarchitect` | plan `epics/auth.md` | scope `src/auth/**` | opened i7 | active
- epic `billing` | architect `main` | plan `plan.md` | scope `src/billing/**` | opened i8 | active
```

- A row may end `| after `<epic>,…``: those epics run first; absent is bottom.
- Never edit a subarchitect's `epics/<epic>.md`; read its previous `iterations/<n>/epics/<epic>/summary.md` and concerns, not every task.
- `opened i<N>` = iteration first seen; close with `closed i<N>: <reason>` only when no non-terminal task remains; closed names never reopen.
- `decision: done` requires no active epic with a non-terminal task.

Your top-down direction pass follows your turn: name in `epicConsults` the subarchitect-owned epics needing new direction; an epic you leave out keeps its plan. Omit the field to consult all active epics.
{%- endif %}

## Steers

Answer every steer with one `steerAnswers: {steer, answer}` entry citing its id; silence is not an answer.

## Delivery status

Per-slug status lives in `delivery-status.md` beside the plan, never the outcome.
