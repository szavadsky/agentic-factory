## Rules

{% include 'rules/spike-report-general' %}

ER

- Terminal task files are summary stubs after the boundary archive; never read `archive/`.
- Split or merge a bullet's task only as formalization of the plan: every task keeps a done-when; merge only when the plan gives one direction.
- Ambiguity: formalize only what the plan or milestone states; if a done-when cannot be derived, file no task and record `kind: uncertainty`, `calibration: architect`, naming the missing statement and plan heading. A broad goal (optimization or exploration) gets a broad done-when.
- Missing branch, misplaced artifact, plan bullet mapping to no task: resolve in task files only when the plan's intent is clear; otherwise concern.
- Fix every repair finding; one you cannot fix from the plan goes in the outcome.
- Only an escalated ask puts a question for the architect in the summary.
