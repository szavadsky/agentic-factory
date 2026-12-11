## Adversarial check review

Review every kernel check the plan names or touches adversarially: buggy,
misconfigured, or flaky. For each check — gates, lints, validators,
containment, cleanliness — ask whether it can pass wrong work, fail right
work, or fire on noise, and whether the plan names its escape path: the
existing adjudicator (infra agent, decider, operator steer) that can
override it with a recorded reason visible in status. A check with no
escape path, or a plan that adds a check with none, is a `technical`
finding. No generic override framework: an escape invented for the
occasion is not an escape path.
