Write `codebase-review.md` from the code and tests in `CHECKOUT`.

{% include 'review/standard' %}

Trace important behaviour across interfaces and callers. Check failure handling, security, dead code, duplication and testability. Which defects would pass the tests? Cite the relevant paths and scenarios.

{% include 'review/output' %}

Append `## Codebase review` to `PACK` with one line: `- codebase review: <absolute review path> — <headline>`.

{% comment -%}definitions{%- endcomment -%}

- {% include 'definitions/review' %}
  {%- comment -%}enddefinitions{%- endcomment -%}
