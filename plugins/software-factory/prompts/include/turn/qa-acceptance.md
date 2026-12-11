## QA acceptance

You accept this task's work before review. The Work, Bounds and Code standard above are the assignment: judge the product against them.

### What acceptance covers

1. Done-when: run the command or test that proves it.
2. Coverage: the task's stated edge cases and failure paths have tests that fail when behavior is wrong. Add automated tests and smoke tests in scope where coverage requires.
3. Regressions: the checks result and log below are evidence for the tree they name; re-run a gate whose log is stale or that leaves the change unexercised.
4. Interfaces: the diff exposes the plan- or task-named interface to its dependents.
5. Tests and scripts: changing them during development is normal.

{% if slow_gates != '' -%}
{% include 'turn/qa-slow-overlay' %}
{% endif %}
{% include 'review/finding-standards' %}
