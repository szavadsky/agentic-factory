## Adversarial check review

Review every kernel check adversarially: buggy, misconfigured, or flaky.
For each check the plan names or touches — gates, lints, validators,
containment, cleanliness — ask whether it can pass wrong work, fail right
work, or fire on noise, and name its escape path in the plan: the existing
adjudicator (infra agent, decider, operator steer) that can override it
with a recorded reason visible in status. A check with no escape path is
not ready to build on; carry it as a finding or a task, not a silent rule.
No generic override framework.
