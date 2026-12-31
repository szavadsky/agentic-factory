**Software design**

- Decompose production code and tests together: module boundaries, test seams, shared fixtures, real interactions and failure cases. What bug could slip past green tests?
- Weigh reuse, libraries and shared classes against simpler local code. Identify documentation needs: inline rationale, user help or a separate design task.
- Review correctness, usability, lean code and tests. Compare test times with goal start; speed up checks without losing coverage.
- Set direction for security, failure containment, observability and performance where they affect the goal. Follow repo conventions.
