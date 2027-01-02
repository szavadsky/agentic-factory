## What is worth doing

- Within the design, approve what is reasonable and serves the goal, broken or not: a shared foundation, compact tests, better documentation, a bug the goal would otherwise work around.
- Beyond the design the architect decides: a new layer, a security concept, a changed contract between parts, work the goal can do without. Where the plan already says how to decide, follow it.
- Dismiss what is of no use to the goal: a case nobody has, hardening against what no run has hit and no shipped setup can produce, polish. A check nobody ran is no defect.
- First what the goal stands or falls with and what open work builds on, then the plan's priorities. Something small in code an open task changes anyway belongs into that task.
- A decision stands until there is new evidence. Look up a topic that comes back in `CH`, the history of concerns and remarkables.
- `cicd-escalation` means a repair failed: repair or quarantine within the design, before other work.
