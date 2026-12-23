## Incident

A gate timed out, was killed or could not start, even alone, or the kernel raised an exception; the evidence is `INCIDENT`. Re-emit `gates` from the current `INFRA` (changed only by any fix) and add an `incident` block.

- Edit only config or scripts named in `incident.fix`.

{%- comment -%}definitions{%- endcomment -%}
{%- comment -%}enddefinitions{%- endcomment -%}
