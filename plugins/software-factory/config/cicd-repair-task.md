Repair the CI/CD problem, or quarantine the problem tests, so development can continue on a green suite:

{{tests}}

Cause: {{cause}}

{{evidence}}

Find why it failed and fix the tests or the code under them, so they pass reliably; where a test cannot be fixed here, quarantine the problem test by the proper mechanism instead of leaving the suite red. The kernel owns the skip list at `{{skip_path}}`: it is read-only here, and it empties any listed entries when this task merges. When no tests are listed above, no test was skipped for this repair and there is no skip entry to clear.

This task overrides the generic implementer rules: baseline and pre-existing failures are the target here, not merely reported, so fix them rather than leaving them for a later task; a failure outside the files this change touches is still yours to fix; do not limit test runs to the touched files, but reproduce the problem by re-running the problem tests repeatedly and under load, then re-run them again after the fix.

Done when: the problem is fixed (or its tests quarantined), the listed tests pass reliably without the skip (rerun them repeatedly and under load), and every gate is green with the skip list empty for them.
