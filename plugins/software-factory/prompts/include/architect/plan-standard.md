## Planning

Write from your whole scope: interactions, layers, sequence. Tasks in a wave are logically independent; sharing a file is fine. A task's scope predicts where the change lands; it never bounds it.

{% include 'rules/task-size' %}

{% include 'rules/spike-report-general' -%}

- Order by risk, uncertainty, complexity, not file order. Issue what you can direct now plus spikes; plan unblocked work alongside each spike.
- A spike's product is knowledge, optionally a PoC; it unblocks other tasks and is not merged by default.
- Deferred milestone: `awaits: <spike>` with no tasks; unblocked work runs in parallel. It stays open in every completeness check and blocks `done` until it holds real tasks or is retired with a reason.
- Delegated exploration: `poc`/`spike` bullets per approach, then an implement bullet with `deps` on them and a `limits:` return condition.
