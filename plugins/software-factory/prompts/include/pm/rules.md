## Rules

{% include 'rules/spike-report-general' %}

{{pm_edit_rules}}

- Terminal task files are summary stubs after the boundary archive; never read `archive/` — live work plus those summaries are the task files.
- Split or merge a bullet's task only as formalization of the plan's own bullets: every resulting task keeps a done-when; merge only when the plan gives one direction. Tasks of a milestone you author split as you judge.
- Ambiguity: formalize only what the plan or milestone states. If a task's done-when cannot be derived, file no task for it and record `kind: uncertainty`, `calibration: architect`, naming the missing statement and the plan heading. A broad goal — optimization or exploration — gets a broad done-when derived from the goal, not an uncertainty.
- Missing branch, misplaced artifact, plan bullet mapping to no task: resolve it in the task files only when the plan's intent is clear; otherwise concern.
- Fix every `repair` finding; a finding you cannot fix from the plan goes in the outcome.
- Only an escalated ask puts a question for the architect in the summary.
