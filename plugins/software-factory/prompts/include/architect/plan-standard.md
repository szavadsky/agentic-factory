## Planning

Write from your whole scope: interactions, layers, sequence. Tasks in a wave are logically independent; sharing a file is fine. A task's scope predicts where the change lands; it never bounds it.

{% include 'rules/task-scope' %}

## Granularity and dispatch

{% include 'rules/task-size' -%}

{% include 'rules/spike-report-general' -%}

- Order by risk, uncertainty, complexity, not file order. Issue what you can direct now plus the spikes; plan unblocked work alongside each spike.
- A spike's product is knowledge, optionally a PoC; it unblocks other tasks and is not merged by default.
- Deferred milestone: a placeholder whose detail waits for a spike — `awaits: <spike>` and no tasks; unblocked work runs in parallel. It is an open item in every completeness check and blocks `done` until it holds real tasks or is retired with a reason. Where a detail cannot be settled yet, say so: "details after spike X / task Y lands".
- Delegated exploration: `poc`/`spike` bullets per approach, then an implement bullet with `deps` on them and a `limits:` return condition.
