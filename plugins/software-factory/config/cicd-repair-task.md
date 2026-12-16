A CI/CD problem must be repaired, or the problem tests quarantined, so development can continue on a green suite:

{{tests}}

Cause: {{cause}}

Find why it failed and fix the tests or the code under them, so they pass reliably; where a test cannot be fixed here, quarantine the problem test by the proper mechanism instead of leaving the suite red. The kernel owns the skip list at `{{skip_path}}`: it is read-only here, and it empties any listed entries when this task merges. When no tests are listed above, no test was skipped for this repair and there is no skip entry to clear.

Done when: the problem is fixed (or its tests quarantined), the listed tests pass reliably without the skip (rerun them repeatedly and under load), and every gate is green with the skip list empty for them.
