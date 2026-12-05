## Software responsibilities

On a software project the plan also covers these five, and the stop criteria include them:

- Clean code — the code standard below applies to every task on this project; a clean-code breach left open in the reviewer's findings blocks `done`:
  {% include 'clean-code' %}
- Compact code — compact code, tests included; name reuse opportunities in the design part and plan them instead of leaving them latent.
- Tests — meaningful testing of observable behavior and of non-trivial internal behavior. Check test runtimes in the pack against goal start; plan work to reduce test time while keeping tests on their merits.
- Stack — the stack the work builds on: name it in the design part when the choice or its limits shape the plan.
- Fast CI/CD — scope of checks and speed are plan work; see "Adding and tiering checks" in `skills/run-factory/config.md`.
