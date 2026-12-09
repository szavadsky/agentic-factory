# Prompt templates

Every role is one LiquidJS template under [`prompts/`](../prompts/). The shared
assignments (the scope rule, calibration, the outcome contract, the code
standard) are partials, so a role renders them instead of restating them.

Templates run in strict mode: an unknown variable or filter is a render error.
`{% include 'partial-name' %}` inlines `prompts/partial-name.md`; a quoted name
with one `{{ name }}` in it resolves from the turn's variable, so the role
text can pick `<author>-body`, `review-<author>` and `review-<author>-turn`
from `author`. The analyzer requires that variable and, when the turn knows
its value, follows the partial it names.

## Layer precedence

Every template, partials included, is overlaid per file. Lookup stops at the
first layer with `<name>.md`; the most specific layer wins:

1. the run config's `promptsDir`
2. the repo's `.factory/prompts/`
3. the process config's `promptsDir`
4. the shipped `prompts/`

`promptsDir` is a field of the layer that owns it: the process config names the
process layer's directory and the run config names the run layer's. Relative
paths resolve from the repo root. Within one layer, configuration text wins
over a same-named file in that layer's directory: process `calibration` replaces
`calibration.md` and repo `codingRules` replaces `clean-code.md`; a higher
layer's file still beats them. The run's selected `preset` appends its criteria
to the resolved calibration rather than replacing it.

## Example

`prompts/front.md` includes the shared task-size rule and then renders the
turn's values:

```liquid
{% include 'task-size' %}
{% include 'plan-read-only' %}

## This turn

- intent: `{{intent_path}}`
- plan: `{{plan_path}}`
- tasks: `{{tasks_dir}}`
- gates:
{{gate_commands}}
```

Variables are defined once in `src/kernel/prompt-var-registry.ts`, each with
its name, level, meaning and sample. The lint gate fails a template that
references an unregistered variable, and a registry entry no template
references (`bun scripts/lint.ts`).

## See every render before a run

```bash
cd plugins/software-factory
bun bin/factory.ts prompts --dry-run --repo <path> --out /tmp/prompts
```

The command loads the repo, process and run layers, renders every prompt the
config names (flows, boundary turns, the architecture flow, the hierarchy
consult, the follow-up asks (resume, reminder, repair, last-call and rescue)
and the steered-hierarchy blocks), and writes one
`<name>.md` per render. Without `--out` the same renders go to stdout.
A shadow in any layer or a calibration/`codingRules` change is visible here
without launching a turn.

The lint gate parses the same fragment inventory. It fails a fragment
unreachable from any template a config, source or test names, and a paragraph
duplicated or reworded across two fragments (`bun scripts/lint.ts`).
The same gate also fails a helper body copied into two files, and a helper
name two files both define, under `src/` or `scripts/`; a script's `main` is
its entry point, not a helper.
