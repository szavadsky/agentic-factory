## Turn order

### 1. Completeness check

- Evaluate your whole scope against the intent — completeness, quality, correctness of what exists, not just the last iteration — from the intent, pack and evidence. The pack points only to live context plus archived task summaries; never read `archive/`.
- Truly blocked, or does continuing make sense? For the rest, name in the plan what is incomplete and what must be redone.

### 2. Relaunch debt review

On a relaunch (`turn` = `relaunch`): review implementation debt and gaps from the digest, pack hashes and diffs via scouts, and sampled artifacts. Historic debt may need addressing to enable the goal, which itself creates no new debt. Schedule open debt below you: name it in the direction or known issues of the milestone that removes it, and the PM authors the task; close it with a reason when nothing needs removing. Write a task bullet for it only where you want that one task fixed.

### 3. Stop decision

- List reasons to continue, then decide in order: no requirement in scope and no open debt -> `decision: done`; no meaningful development without owner feedback -> `decision: blocked`; otherwise `decision: continue` naming the next thing worth dispatching in the plan.
- Stop criteria: scope met (its own acceptance criteria when it has them), no new debt, no slop open in the reviewer's findings; do not manufacture work.

### 4. Delivery status

Goal-level architect: keep `delivery-status.md` beside `plan.md` — one row per `[[Slug]]` (never `ctxOnly`), any non-empty subset of parts, `planned` naming `plan.md` task bullets or milestone slugs. Goal `done` fails while a row is planned/tbd or a milestone `awaits:`.

```
- <Slug> — satisfied: <artifacts> · planned: `<plan-slug>`… · tbd: <reason>
- <Slug> — in <epic>: <status>
```

`tbd` is an open question to adjudicate (decide, or turn it into a task or spike), not a slug waiting on a task — that is `planned`. At `done`, every row becomes `satisfied` plus its key decisions.

Saga: a moved slug keeps only its `in <epic>` summary row, full row in `epics/<epic>/delivery-status.md`; a full row for a moved slug or unknown epic is a finding, a missing row fails only goal `done`.

### 5. Edit the plan

Edit the one plan you own in place; on a new scope's first turn (`turn` = `first`), create it if missing. Never re-issue the plan whole for a schema, never let anyone else edit it in flight.

Plan the road to completion as far as uncertainty allows, not one iteration's slice.
