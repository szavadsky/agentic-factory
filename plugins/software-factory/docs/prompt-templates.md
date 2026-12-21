# Prompt templates

Every role is one LiquidJS template under [`prompts/`](../prompts/). The tree
mirrors in every overlay layer:

- `top/initial/<name>.md` — turn-opening role prompts (implementer, reviewer,
  architect, …)
- `top/messages/<name>.md` — standalone kernel messages (resume, repair and
  ladder asks, pack sections, …)
- `include/<path>.md` — partials included by those templates (rules, outcome
  and review fragments, decider signal/verdict fragments, author bodies,
  project-type fragments, …)

Shared assignments (the scope rule, calibration, the outcome contract, the
code standard) are partials under `include/`, so a role renders them instead
of restating them.

Field descriptions for the kernel's demarcation schemas (task front matter,
step outcomes, holds, class, infra, gate adjudication) live under
`include/fields/{schema}/{field}.md`, where `{field}` is the dotted property
path, with array item properties joined under the array field
(for example `concerns.kind`); they overlay and take
addenda like any include, and `factory schemas` attaches them as the JSON
Schema descriptions, failing on a missing field file.

Code and config name top prompts by their bare name (`render("resume")`,
`prompt: implementer`); the loader resolves a bare name per layer at
`top/initial/<name>.md`, then `top/messages/<name>.md`. Defining the same bare
name under both folders in one layer is an error. A fragment's full identity
is its path relative to the prompts root without `.md` (for example
`include/rules/clean-code`, `top/initial/implementer`).

The turn map adds two message templates, `top/messages/turn-map-instruction.md`
and `top/messages/turn-map.md`. `turn-map-instruction` is the bounded wire
instruction: it carries the map path, a pointer to the complete ask's
`instruction` section, the assignment pointers, the outcome and validation
lines, and the section list. `turn-map` is the map document: the entry
points, a `## Sections` index giving each section's exact line range and
byte size, and each section body — with the rendered role ask as the
`instruction` section and the prepared evidence values as their own
sections. Both are ordinary templates, so each overlays per file like any
other template: a more specific layer's `turn-map-instruction.md` or
`turn-map.md` replaces the shipped file wholesale. In the assembled ask,
the role render becomes the map's `instruction` section, rather than
standing alone as the whole message.

Templates run in strict mode: an unknown variable or filter is a render error.
`{% include 'rules/clean-code' %}` inlines `prompts/include/rules/clean-code.md`;
a quoted name with one `{{ name }}` in it resolves from the turn's variable,
so the text can pick `author/{{ author }}/body`, `author/{{ author }}/review`
and `author/{{ author }}/review-turn` from `author`,
`project-type/{{ project_type }}` from `project_type`, and the decider's
`decider/signal/{{ signal_key }}` / `decider/verdict/{{ signal_key }}` from
`signal_key`. The domains come from the tree: authors are the subfolders of
`include/author/`, project types are the files of `include/project-type/`,
and signal keys are the decider's fragment keys. The analyzer requires the
variable and, when the turn knows its value, follows the partial it names.

## Layer precedence

Every template, partials included, is overlaid per file. Lookup stops at the
first layer with the mirrored file; the most specific layer wins:

1. the run config's `promptsDir`
2. the repo's `.factory/prompts/`
3. the process config's `promptsDir`
4. the shipped `prompts/`

`promptsDir` is a field of the layer that owns it: the process config names the
process layer's directory and the run config names the run layer's. Relative
paths resolve from the repo root. Within one layer, configuration text wins
over a same-named file in that layer's directory: process `calibration`
replaces `include/rules/calibration.md` and repo `codingRules` replaces
`include/rules/clean-code.md`; a higher layer's file still beats them. The
run's selected `preset` is an in-memory addendum of the calibration partial
at the run layer, so its criteria append to the resolved calibration rather
than replacing it. A repo shadows a role at
`.factory/prompts/top/initial/<name>.md` (or `top/messages/<name>.md` for a
message prompt) and a partial at `.factory/prompts/include/<path>.md`.

## Addenda

Any template may carry addenda: `<template>.addendum.md` files beside it in
any layer — for example `.factory/prompts/include/rules/clean-code.addendum.md`
adds repo rules on top of the shipped clean-code text without replacing it.
The base text is the most specific layer's template (config text counting as
its layer's template, as above). Addenda from layers at or more specific
than the base's layer stack, least specific first; a full replacement in a
more specific layer drops every lower layer's addenda with its base. To
replace a template outright, put the whole mirrored file in your layer
instead of an addendum.

Placement: when the base contains the marker `{% addendum %}` (whitespace
control variants such as `{%- addendum -%}` count), the joined addenda
replace the marker; otherwise they are appended after the base text. A
template with no addenda renders unchanged, marker or not. The lint gate
fails an addendum whose base exists in no layer in the shipped prompt trees
(the package and the sibling self-improve prompts) and a base carrying more
than one marker. A repo, run or process overlay's addendum whose base exists
in no layer is a load error instead, as is a flat `*.md` file directly in an
overlay layer dir. Addendum files are not templates themselves: the
inventory, budgets and orphan checks ignore them.

## Migrating from the flat layout

Older prompt trees kept every template as a flat file at the root of
`prompts/`. The loader no longer reads that layout; each file moves to the
tree path that is its identity. The load error names the file and the
mirrored path to move it to.

- A role prompt `prompts/<name>.md` becomes `top/initial/<name>.md`; a kernel
  message of the same name becomes `top/messages/<name>.md`. Keep one of the
  two per layer: defining the same bare name under both folders in one layer
  is an error.
- A partial `prompts/<path>.md` becomes `include/<path>.md`, and its
  `{% include %}` sites name it by that path without `.md`.
- An addendum `prompts/<template>.addendum.md` moves beside its template as
  `<template>.addendum.md` in the same layer.

Overlays migrate the same way: `.factory/prompts/` mirrors the tree file for
file rather than keeping copies at the root.

## Example

`prompts/top/initial/front.md` includes the shared task-size rule and then
renders the turn's values:

```liquid
{% include 'rules/task-size' %}
{% include 'rules/plan-read-only' %}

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

Two variables point at the JSON Schemas the kernel writes into
`<goal>/schemas` before the first turn: `schemas_dir` (goal level, the
directory) and `outcome_schema_path` (iteration level, the file this step's outcome
is validated against — its narrowed `outcome-<contract>.schema.json`, or the
generic `outcome.schema.json` when the step has no narrowed contract). A
template that names a file under `{{ schemas_dir }}/` must name one
`factory schemas --out` writes; the lint gate rejects any other name.

## See every render before a run

```bash
cd plugins/software-factory
bun bin/factory.ts prompts --dry-run --repo <path> --out /tmp/prompts
```

The command loads the repo, process and run layers and renders every prompt
the config names (flows, boundary turns, the architecture flow, the hierarchy
consult, the process repair default, and the runtime follow-up messages, blocks
and subagent definition). Turn-mapped prompts — step/turn-owned prompts, their
repair and unfinished asks, the process repair default and top/resumed
variants — render as the agent-visible ask: the wire instruction plus the
mapped contents, rather than as the bare role template. Message templates,
partials and the subagent definition render as their effective raw template.
Both wrapper templates (`top/messages/turn-map-instruction.md` and
`top/messages/turn-map.md`) also render on their own and no map file is
written. It writes one `<name>.md` per render. Without `--out` the same
renders go to stdout. A shadow in any layer, an addendum, or a
calibration/`codingRules` change is visible here without launching a turn.

The lint gate parses the same fragment inventory. It fails a fragment
unreachable from any template a config, source or test names, and a paragraph
duplicated or reworded across two fragments (`bun scripts/lint.ts`).
The same gate also fails a helper body copied into two files, and a helper
name two files both define, under `src/` or `scripts/`; a script's `main` is
its entry point, not a helper.
