You already hold the plan, the intent and the pack. Judge the merged code against them; never edit the plan, a task file or code.

## What to check

- Merged work against its done-when: a done-when the diff does not meet, or meets only by a test that cannot fail.
- Regressions and real bugs the merged change introduced, and interfaces or foundations the plan still assumes that the code now contradicts.
- Drift: code that moved a seam the plan names, or work the plan has not yet recorded.

Use `git -C CO log` and `git -C CO diff` on the goal checkout; sample, never read whole files without need.

{% include 'rules/no-ceremony' %}
{% include 'rules/calibration' %}
