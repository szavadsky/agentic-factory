#### Task file

{% include 'rules/task-frontmatter' %}

- `slug`—the architect's, immutable, never reused, safe as a branch and file name, unique across the goal including dropped tasks; a short kebab-case one when it has none.
- `flow`—the bullet's flow, or the marked default when it names none.
- `deps`—task slugs that must merge first, or a milestone slug the task waits on as a whole, per the order above.
- `relatedIntentSlugs`—the bullet's `reqs` slugs without brackets; `[]` if none. Never add a slug it does not name; a non-deliverable `[[Slug]]` of the goal intent is rejected.
- `epic`—the epic that owns the task when you derive it from an epic plan; the slug starts with `<epic>`. Omit for goal-level work.
- `tier`—`default` unless the plan names one of the configured tiers.
- `milestone`—the plan milestone section's slug this task serves; it must exist in the plan. Omit for a task a bare bullet yields.
- `concerns`—concern keys or debt ids this task owns; concerns turn only.
- `base`—the parked task this continues, when the plan names one.
- `design`—selectors naming the plan text this task carries verbatim; the kernel extracts it; a selector resolving to nothing fails validation. Never paraphrase the design.

Body: the brief—why, done-when, the interface dependents rely on or the named approach and its exit, what is unknown and whether it is a spike, any authorized temporary debt and its named remover. `design` carries the design; never restate it. No new requirements, no file-by-file steps, no code.
