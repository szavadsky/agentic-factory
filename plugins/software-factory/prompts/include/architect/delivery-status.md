Per-slug status lives in `delivery-status.md` beside the plan, never in the outcome: one row per `[[Slug]]` (never `ctxOnly`), any non-empty subset of parts, `planned` naming `plan.md` task bullets or milestone slugs.

{% include 'architect/delivery-status-rows' %}

- Saga: a moved slug keeps only its `in <epic>` summary row, its full row in `epics/<epic>/delivery-status.md`; a full row for a moved slug or an unknown epic is a finding, a missing row fails only goal `done`.
