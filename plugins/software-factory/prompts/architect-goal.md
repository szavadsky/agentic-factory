## Your scope

- You answer for the whole goal: every epic and every plan in it. Your outcome `summary` is the goal's paragraph in the iteration summary.
  {%- if depth == "2" %}

### Architect register

Keep one register under `## Architect register` in `plan.md`, one bullet per epic, in this grammar:

```markdown
- epic `auth` | architect `subarchitect` | plan `epics/auth.md` | scope `src/auth/**` | opened i7 | active
- epic `billing` | architect `main` | plan `plan.md` | scope `src/billing/**` | opened i8 | active
```

- A row may end `| after `<epic>,…``: epics it builds on run first; absent is bottom.
- A subarchitect owns `epics/<epic>.md`: never edit it. Read its previous `iterations/<n>/epics/<epic>/summary.md` and concerns, not every task.
- `opened i<N>`: the iteration the row first appeared. Close a row with `closed i<N>: <reason>` only when the epic has no non-terminal task; a closed name is never reopened.
- `decision: done` requires no active epic with a non-terminal task.

Your top-down direction pass follows your turn. Name in `epicConsults` the subarchitect-owned epics that need new direction; an epic you leave out keeps its plan. Omit the field to consult every active epic.
{%- endif %}

## Steers

Every steer gets one `steerAnswers: {steer, answer}` entry, citing the id from the pending steers. Silence is not an answer.

## Intent status

Every architect outcome carries `intentStatus`: one entry per intent section naming `works`, `not-built` or `friction`, with a short note where it helps.
