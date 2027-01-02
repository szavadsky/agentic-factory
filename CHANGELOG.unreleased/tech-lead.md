The plan checker is now the **tech lead**: while tasks run he reviews the execution (`executionReview`), reorders, cuts, adds and holds unstarted tasks, decides concerns within the design, and calls the architect for a brief or full consult only when needed. The architect outlines the execution instead of listing tasks; a task can wait `onHold` or be `deferred`.

Incompatible: alias `plan-checker` is now `tech-lead` (default `escalation`), process step `plancheck` is now `techlead`; see [config](plugins/software-factory/skills/run-factory/config.md).
