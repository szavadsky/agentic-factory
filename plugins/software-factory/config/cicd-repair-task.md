The CI/CD unblock turn disabled these tests through the goal's skip list so development could continue:

{{tests}}

Cause: {{cause}}

Find why they failed and fix the tests or the code under them, so they pass reliably without the skip. The kernel owns the skip list at `{{skip_path}}`: it is read-only here, and it empties these entries when this task merges.

Done when: the listed tests pass reliably (rerun them repeatedly and under load) and every gate is green with the skip list empty for them.
