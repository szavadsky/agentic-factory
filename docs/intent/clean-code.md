# Clean code rules

- [[ArchClean]] Clean code.
- [[ArchCompact]] Compact code, tests included; reuse opportunities.

- [[CleanCodeGuidelines]] Shipped as a default prompt fragment — output quality and build priorities:
    - Test real behavior through real system interactions; a timeout detects a hang, never slowness (see RealInteractionTests, TimeoutDetectsHang).
    - Production configuration and prompts are checked (schema, consistency, rendering), never asserted on in tests.
    - These rules specify the result; the build approach is separate: bottom-up implementation, vertical slices, iterative. Build priorities: uncertainties, then layers handling edge cases, then tested slices of user-visible functionality; exact ordering is decided case by case.
    - Edge cases, security posture, failure propagation/containment, observability and performance are architectural direction from day one.
    - Comments: why, only for non-trivial code. Self-documenting code over docs.
    - Public interfaces separate from implementation, preferably in separate files; interface docs readable by humans and agents alike.
    - Where the target repo has its own conventions, the repo's win; these rules are defaults.
    - ADR is a high bar: a long-term decision shaping the project or a whole layer; concise decision/enablement-vs-limitation, tradeoff vs alternative. Not routine decisions, not normal consult outcomes.

- [[LintFailOrOff]] A lint or static-analysis rule either fails the gate or is off. There is no warning level: a finding that nobody has to act on is noise for people and agents.
    - A rule fails the gate when a violation is likely a real defect (wrong behavior, security, data loss, a race) and the rule rarely misfires, or when it enforces a clean-code rule stated by the intent or the repo: dead code, duplicates, file size, complexity, function length, interface kept apart from implementation.
    - Every other rule is off. Formatting belongs to the autoformatter, remaining judgment to the reviewers. Existing warnings are sorted once: raised to a failure or turned off.
    - Turning a rule on covers the existing violations: they are fixed within the same goal, or listed in a baseline that can only shrink.
    - Exceptions are rare. Each sits in the source at the narrowest scope, with the rule and the reason, and a reviewer other than its author tries to refute it. Raising a threshold counts as an exception. An exception that no longer matches a finding fails the gate.
    - The reviewer checks that the defect is gone, not only that the rule is silent (e.g. an error handler narrowed until the linter stops reporting it).
