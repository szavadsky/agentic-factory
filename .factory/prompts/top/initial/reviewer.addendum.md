## Adversarial check review

Review every kernel check the diff touches adversarially: buggy,
misconfigured, or flaky. For each check — gates, lints, validators,
containment, cleanliness — ask whether it can pass wrong work, fail right
work, or fire on noise, and name its escape path: the existing adjudicator
(infra agent, decider, operator steer) that can override it with a recorded
reason visible in status. A touched or added check with no escape path is
a finding. No generic override framework.
