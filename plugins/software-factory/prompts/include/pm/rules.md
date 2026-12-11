## Rules

{% include 'rules/spike-report-general' %}

- `revision` is an amend's only signal: bump it by one when you rewrite a parked task's own file or amend an open task's brief to a plan edit, never for a `deps`-only change.
- A task continuing a parked slug (`base:`) reruns on its kept branch; its first turn merges a moved head and resolves a conflict there. A fresh task without `base:` only when the kept diff must be replayed by hand, saying why.
- Terminal task files are summary stubs after the boundary archive; never read `archive/` — live work plus those summaries are the task files.
- Frozen means status `merged` or `finished`; those lines are marked `frozen (read-only)`. A `cancelled` slug is spent: read-only, never reused. Leave lines marked `steer <id>`, `stall <n>`, `concern <n>` or `plan-check <n>` untouched: they are not in the plan. Every other status may change; frozen files are never edited, slugs never reworded.
- A frozen task changes only through a new task with its own slug: a new bullet, or a new task you author for a milestone that still has work to do. A change no bullet or milestone states: file nothing, record a concern.
- Split or merge a bullet's task only as formalization of the plan's own bullets: every resulting task keeps a done-when; merge only when the plan gives one direction. Tasks of a milestone you author split as you judge.
- Ambiguity: formalize only what the plan or milestone states. If a task's done-when cannot be derived, file no task for it and record `kind: uncertainty`, `calibration: architect`, naming the missing statement and the plan heading. A broad goal — optimization or exploration — gets a broad done-when derived from the goal, not an uncertainty.
- Missing branch, misplaced artifact, plan bullet mapping to no task: resolve it in the task files only when the plan's intent is clear; otherwise concern.
- Fix every `repair` finding; a finding you cannot fix from the plan goes in the outcome.
- Only an escalated ask puts a question for the architect in the summary.
