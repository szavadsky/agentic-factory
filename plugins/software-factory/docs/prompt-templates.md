# Prompt templates

Every role is one LiquidJS template under [`prompts/`](../prompts/). The tree
mirrors in every overlay layer:

- `top/initial/<name>.md` — turn-opening role prompts (implementer, reviewer,
  architect, …)
- `top/messages/<name>.md` — standalone kernel messages (resume, repair and
  ladder asks, pack sections, …)
- `include/<path>.md` — partials included by those templates (rules, outcome
  and review fragments, settler signal/verdict fragments, author bodies,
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
Schema descriptions. A field file renders with `offered`, the values the
field's enum accepts in that schema (empty for a field without an enum), so
prose about a value some turns are refused goes under
`{% if offered contains "<value>" %}`. A field whose shipped file is missing ships without its
description; when an overlay field file is empty or fails to render, the
launch schemas and the generated LSP schemas fall back to the shipped field
file's description instead, while launch preflight still warns naming the
unusable overlay file and each agent turn record lists it under
`undescribedFields`. A broken shipped field file remains a lint error.

Code and config name top prompts by their bare name (`render("resume")`,
`prompt: implementer`); the loader resolves a bare name per layer at
`top/initial/<name>.md`, then `top/messages/<name>.md`. Defining the same bare
name under both folders in one layer is an error. A fragment's full identity
is its path relative to the prompts root without `.md` (for example
`include/rules/clean-code`, `top/initial/implementer`).

The launch folder adds one message template, `top/messages/launch-folder.md`.
It renders the block appended after a turn's role instruction: the folder path,
manifest path, outcome path and validation command. Prepared evidence values
leave the role render and become files under the folder's
`steps/<step>/context/`, referenced by absolute path from the instruction; the
folder also carries `manifest.yaml` and the step's `validate.ts`. The template
overlays per file like any other template: a more specific layer's
`launch-folder.md` replaces the shipped file wholesale. In the assembled ask
the role render is the instruction and the launch-folder block is appended
after it, with no hash-named map file written.

A top carries no launch-cause condition. What one launch cause adds is its own message template, appended after the rendered turn: `intent-annotate` or `intent-carry` (intent turn), `infra-incident` (infra turn with incident evidence), `steward-red-gate` (steward turn with a red gate log). Each refers to the top's declared short names. The `digest-steer` steer gains `digest-steer-repair` while an artifact is unreadable.

Templates run in strict mode: an unknown variable or filter is a render error.
`{% include 'rules/clean-code' %}` inlines `prompts/include/rules/clean-code.md`;
a quoted name with one `{{ name }}` in it resolves from the turn's variable,
so the text can pick `author/{{ author }}/body`, `author/{{ author }}/review`
and `author/{{ author }}/review-turn` from `author`,
`project-type/{{ project_type }}` from `project_type`, and the settler's
`stopped-task-settler/signal/{{ signal_key }}` / `stopped-task-settler/verdict/{{ signal_key }}` from
`signal_key`. The domains come from the tree: authors are the subfolders of
`include/author/`, project types are the files of `include/project-type/`,
and signal keys are the settler's fragment keys. The analyzer requires the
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

## Prompt contract

One contract check (`src/kernel/prompt-contract.ts`) runs in the lint gate
over the shipped prompt trees and in launch preflight / validate over a
config's effective layers; findings name the layer file responsible.
At launch a finding warns in `factory status`. The launch is refused only
when the layers cannot be read, or a turn's prompt (or its repair,
unfinished-turn, resumed, or kernel message template) is certain not to
render, whatever its variables hold: a file in its literal include closure is
unreadable, has a syntax error or includes a missing file, or the closure needs
a name the variable registry does not know and the top does not declare. A
condition around the fault does not excuse it; a guarded or defaulted name is
not needed. The check does not render to decide this. Each prompt it passes is
then rendered once on sample values, with the config-static variables the
launch fixes (`project_type`, `author`, `depth`, `gate_tiers` and the like): a
failure there depends on a value (a computed include, a property of a
variable) and only warns. Required prompts are those of the configured steps,
the architecture and hierarchy turns the process config leaves on, the turns
the kernel selects itself (`stopped-task-settler`, `front-type`, the subarchitect host),
and the kernel-sent message templates under `top/messages`. The refusal names
the file to fix. A required prompt that no layer has is refused whether or
not any layer adds to the shipped templates, naming the process file and
the step. `factory validate` splits them the same way: warnings, and
findings that exit 1.

Every top template (`top/initial`, `top/resumed`, `top/resumed-denovo`,
`top/messages`) ends with a final definitions block:

```liquid
{%- comment -%}definitions{%- endcomment -%}
- `TASKFILE` = `{{ task_path }}`
- `FINDINGS` = `{{ findings | default: "none" }}`
{%- comment -%}enddefinitions{%- endcomment -%}
```

Each line declares one valid variable name with its value expression or
literal default; static prose uses short names literally and comes before
the definitions; the addendum marker comes before the definitions.

An item may instead be `- {% include 'definitions/<name>' %}`: the fragment
under `include/definitions/` holds declarations several tops share, without the
first bullet, and may include others the same way. The check reads them as if
written in the top, and an overlay may replace the fragment like any include.

`defined(X)` guards (including `not defined(X)`) work in conditions; include
variables must be declared by every chain reaching the include, or only
guarded by `defined(X)` when at least one chain declares them (superset vs
intersection): the intersection is the set declared on every chain, the
superset is the set declared on at least one chain.

- Prefix rule (initial/resumed-denovo): no launch-level dynamic variable in
  output/condition before addendum/definitions; config-static values
  allowed; checked by static analysis and two sample renders.
- Tone rule: no ALL-CAPS prose words, `must`, `critical`; code spans and
  declared names exempt.
- Name rule: a backticked upper-case name (`W`, `PENDING_SIGNAL`) in a top
  chain's prose is declared by a definitions block in that chain; a message
  may also use a name any non-message top chain declares. A name inside a
  longer code span counts too (`git -C CHECKOUT log`, `TD/<slug>.md`, `i<N>`);
  options (`-C`), `$VAR`, Liquid and file names (`README.md`) do not.
  Upper-case literals such as `TODO` are listed in
  `config/prompt-literal-names.json`.
- Hydration rule: variables listed in `config/prompt-artifact-vars.json`
  carry artifact bodies and are rejected in every top and message. Reference
  the prepared context file instead: `<name>_path` and `<name>_summary`
  (`outcome_example_path` for the outcome example; `steers_path` with the
  `steers_index` lines; `digest_path`, `steer_path` and `infra_path` for
  files that already exist). A path is empty when there is nothing to read.
- Rendered variant budget rule: `config/prompt-budgets.json`, rendered bytes
  per variant, resumed-denovo never above initial. Every turn top has an entry; a message is measured when it has one (`pm-mode`, appended to every PM turn). The budgets are sized for the
  shipped templates, which is all the lint gate measures. In preflight /
  validate an overlaid render over budget also names the overlay's share: its
  bytes beyond the shipped templates' own render.
- Field bijection: every schema field has exactly one field file and every
  field file names exactly one schema field.
- Offered values: where a turn's outcome schema refuses an enum value, the
  field's rendered text must not contain that value as a word.
- Schema links: a template that names `{{ schemas_dir }}/<name>.schema.json` must name a file `factory schemas --out` writes; lint rejects any other schema filename.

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

A top states what to produce using short names, then declares them in its final definitions block; `prompts/top/initial/scout.md` abridged:

```liquid
You are the scout: map a goal that needs a plan. Read the intent `INTENT`, then walk the goal checkout `CHECKOUT`.

{% include 'rules/plan-read-only' -%}

## This turn

{%- comment -%}definitions{%- endcomment -%}
- `INTENT` = `{{ intent_path }}`
- `CHECKOUT` = `{{ checkout }}`
{%- comment -%}enddefinitions{%- endcomment -%}
```

`src/kernel/prompt-var-registry.ts` keeps each variable's level and sample;
what a variable means is written only in the templates that render it.
The lint gate fails a template that references an undeclared or
unregistered variable, and a registry entry no template references
(`bun scripts/lint.ts`).

Two variables point at the JSON Schemas the kernel writes into
`<goal>/schemas` before the first turn: `schemas_dir` (goal level, the
directory) and `outcome_schema_path` (iteration level, the file this step's outcome
is validated against — its narrowed `outcome-<contract>.schema.json`, or the
generic `outcome.schema.json` when the step has no narrowed contract). A
template that names a file under `{{ schemas_dir }}/` must name one
`factory schemas --out` writes; the lint gate rejects any other name.

The exported JSON Schemas and the launch-folder schemas are written for agents,
editors and the artifact LSP; Zod decides what the kernel accepts. Zod's export
leaves out what JSON Schema cannot express — rules across fields (such as unique
gate names in `infra.yaml` or a process task type's declared group) and
transforms (strings are trimmed before length checks). JSON Schema `format` is
an annotation, not a check; Zod emits a pattern beside it for date-time. A
value an exported schema accepts can still fail `factory validate`.

## See every render before a run

```bash
cd plugins/software-factory
bun bin/factory.ts prompts --dry-run --repo <path> --out /tmp/prompts --values <file>
```

The command loads the repo, process and run layers and renders every prompt
the config names (flows, boundary turns, the architecture flow, the hierarchy
consult, the process repair default, and the runtime follow-up messages, blocks
and subagent definition). Turn prompts — step/turn-owned prompts, their repair and unfinished
asks, the process repair default and top/resumed variants — render as the
agent-visible ask: the role instruction with prepared evidence paths plus the
launch-folder block and its prepared file bodies, rather than as the bare role
template. Message templates, partials and the subagent definition render as
their effective raw template. The launch-folder message template also renders
on its own and no folder is written. It writes one `<name>.md` per render. Without `--out` the same
renders go to stdout, and stdout also prints each top's variable inventory
with defaults and each include's chains, intersection and superset. A
shadow in any layer, an addendum, or a calibration/`codingRules` change is
visible here without launching a turn.

The lint gate runs the same prompt contract check over the shipped prompt trees (`bun scripts/lint.ts`): dead or missing includes, undeclared include variables, definitions blocks, prefix/tone/hydration rules, field bijection, schema file links and rendered budgets all fail there before launch.
The same gate also fails a helper body copied into two files, and a helper
name two files both define, under `src/` or `scripts/`; a script's `main` is
its entry point, not a helper.
