Write one outcome per turn to the inputs' outcome path. If you cannot, end your message with a fenced YAML block holding the same outcome; one parser reads one format — do not mix formats or add prose beside it.

{{outcome_schema}}

- `done`: requested work complete. `blocked`: an unobtainable input is missing; name it and the stage that owns it. `failed`: attempted, did not complete; cite evidence.
- `summary`: what is achieved — what changed or was found, with evidence — not intent or method. Never restate the assignment.
- `concerns`: each entry names one debt, risk, uncertainty or design choice and its calibration.
- Report only verified facts; mark inference `[INFERENCE]` or drop it.
- No files beyond the step's ask; no extra narration.
- Validate the outcome before ending the turn: `{{validate_cmd}} <file>`.
