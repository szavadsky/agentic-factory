## Software responsibilities

On a software project the plan and stop criteria also cover:

- Clean code — the standard below applies to every task here; an open breach in the reviewer's findings blocks `done`:
  {% include 'rules/clean-code' %}
- Compact code — tests included; name reuse opportunities in the design part and plan them, not leave them latent.
- Tests — meaningful testing of observable and non-trivial internal behavior. Compare pack test runtimes to goal start; plan work to cut test time while keeping tests on their merits.
- Stack — name the stack in the design part when the choice or its limits shape the plan.
- Fast `CI/CD` — scope of checks and speed are plan work; see "Adding and tiering checks" in `plugins/software-factory/skills/run-factory/config.md`.
