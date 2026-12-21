# Clean code rules

- [[ArchClean]] Clean code.
- [[ArchCompact]] Compact code, tests included; reuse opportunities.

- [[CleanCodeGuidelines]] Shipped as a default prompt fragment — output quality and build priorities:
    - Test real behavior.
    - These rules specify the result; the build approach is separate: bottom-up implementation, vertical slices, iterative. Build priorities: uncertainties, then layers handling edge cases, then tested slices of user-visible functionality; exact ordering is decided case by case.
    - Edge cases, security posture, failure propagation/containment, observability and performance are architectural direction from day one.
    - Comments: why, only for non-trivial code. Self-documenting code over docs.
    - Public interfaces separate from implementation, preferably in separate files; interface docs readable by humans and agents alike.
    - Where the target repo has its own conventions, the repo's win; these rules are defaults.
    - ADR is a high bar: a long-term decision shaping the project or a whole layer; concise decision/enablement-vs-limitation, tradeoff vs alternative. Not routine decisions, not normal consult outcomes.
