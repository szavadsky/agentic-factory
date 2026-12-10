- File `{{ outcome_path }}`: one YAML outcome per turn. Schema `{{ outcome_schema_path }}`. Validate before ending the turn: `{{ validate_cmd }} {{ outcome_path }}`.
- No file possible: end the message with one fenced YAML block holding the same outcome; one parser reads one format — do not mix formats or add prose beside it.

{{outcome_schema}}

- `status`: `done` — requested work complete; `blocked` — an unobtainable input is missing: name it and the stage that owns it; `failed` — attempted, not completed: cite evidence.
- `summary`: what is achieved — what changed or was found, with evidence; never intent, method or a restated assignment.
- `concerns`: one debt, risk, uncertainty or design choice per entry, with its calibration.
- Verified facts only; mark inference `[INFERENCE]` or drop it. No files beyond the step's ask; no narration.
