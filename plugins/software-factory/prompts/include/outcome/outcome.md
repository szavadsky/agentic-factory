- File `{{ outcome_path }}`: one YAML outcome per turn. Schema `{{ outcome_schema_path }}`. Validate before ending the turn: `{{ validate_cmd }} {{ outcome_path }}`.
- No file possible: end the message with one fenced YAML block holding the same outcome; one parser reads one format — do not mix formats or add prose beside it.

- Example: `{{ outcome_example_path }}` (read it before writing the outcome).

- Verified facts only; mark inference `[INFERENCE]` or drop it. No files beyond the step's ask; no narration.
