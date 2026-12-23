# Summary and metrics

Each iteration writes exactly one `iterations/<n>/summary.md` (the outbox entry
references it): status, merged/finished/parked tasks, remarkable concerns,
assumptions and debt, and a waste section naming every wasted turn's record
with rebutted reviews counted apart. The next iteration's context pack carries
that waste section.

`metrics.yaml` is rebuilt from the usage records; `mailbox/outbox/metrics.yaml`
references it: architect launches and turn count, architect cost, token and
turn share, cost and list cost per merged task, incident counts (infra retries,
fallback hops, outcome-repair turns, merge conflicts, merged-gate failures, and
change-requests-exhausted, no-progress, empty-diff and overflow parks), the zero-edit park
rate (failed, invalid-outcome and empty-diff parks whose last implement turn
committed no files, over implement turns), turns the unfinished ask recovered, plus rescue recoveries in legacy stores written before the rescue ask was removed, loop incidents (no-progress and empty-diff parks; a spike's
empty finish and overflow parks are not loop incidents), wasted turns by reason
and by role and alias (complete implementer failure; structure: protocol,
containment, outcome channel, infra; incorrect rejection — a flaky red, a gate
timeout or an infra-misjudged rejection), quota stops that
landed no work reported apart from waste (a failed launch that landed work
still counts), rebutted review turns counted apart as accepted tax, QA-only
catches per task (findings no gate failure or reviewer finding carried, before
or — since the reviewer runs after QA — after the QA turn) with a sampled catch
naming its record and who else carried it, human interventions (processed
steers) and the observable operator-act counter (steers plus containment
outside-changes and integration-moved merges), gate and commit wall time, and
turns, tokens, cost and work (committed files/lines) by role, alias and model,
with gate runs credited to the script role.

Costs come from the price table, and every retry or fallback call the harness
reports in `attempts` is priced too, each call once. A turn whose harness
resolved its model inside one call (an omp `@` alias, which can hop natively)
records each served model with its own tokens and prices each at its own row;
the model table counts the turn in every served row and keeps committed work on
the record's own model row. The hop adds no attempt, the record keeps the
configured alias, and a served model with no price row is unpriced, never `$0`.
A turn whose counters are all zero records `tokensReported: false`, carries no
usage report (so replay reads it as unreported rather than a measured zero), and
is unpriced even when its model has a table entry. A turn neither the harness nor
the table
priced is counted as unpriced, so a total containing one is partial; cost per
merged task is unset only when nothing merged or no turn had a known cost. A
free model prices to a known `$0` through its all-zero table entry, and its
tokens still carry the signal.

See [kernel.md](kernel.md) for the records these figures come from, and
[config.md](config.md) for the price table.
