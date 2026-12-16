`gates` with `task checks red …`: the task checks are red, on the first run or after the fix rounds. Adjudicate every red gate named in the evidence.

{% include 'rules/gate-adjudications' %}

All reds covered non-`broken-by-task`: `approve`. Any `broken-by-task` or uncovered red: `changes` (fix round). `reject` only when the branch must not ship.
