import fs from "node:fs";
import path from "node:path";
import {
  type PromptVariable,
  PROMPT_VARIABLES,
  pageVariables,
} from "./prompt-vars-pages.js";
import type { PromptComposition } from "./prompt-types.js";

/**
 * The prompt-variable reference: one typed descriptor per prompt template and
 * the renderer that writes `prompts/VARIABLES.md`. Adding a variable is one
 * descriptor line plus a regenerated file; the prompt tests fail when this
 * descriptor and the templates' placeholders disagree.
 */

/** The template-syntax paragraph every page sits under. */
export const TEMPLATE_SYNTAX =
  "Template syntax: [LiquidJS](https://liquidjs.com), strict mode (unknown variable = render error; unknown filter = render error). `{{ name }}` interpolates one value; `{% include 'partial-name' %}` inlines `prompts/partial-name.md`. Every prompt is stable text up to its final `## This turn` block; turn variables live there so providers can cache the prefix, except the implementer's spike opening sentence, which names `report_path` before the body so the commit-first instruction is read first. Renderer defaults also appear above the block, so the prefix is stable only within one checkout and launch.";

/** Prompts and the partials they compose. */
export const PROMPT_COMPOSITIONS: readonly PromptComposition[] = [
  {
    prompt: "architect",
    partials: [
      "`architect-assignment` (`architect-bounds` (`proportion`))",
      "`architect-goal`",
      "`multirepo-note`",
      "`architect-body` (`architect-turn`, `plan-standard` (`plan-history`, `task-scope`, `task-size`), `architect-scope` (`plan-rules`, `calibration`), `architect-software` when `project_type` is `software`)",
      "`outcome`",
      "`plan-review-marks`",
      "`verdict`",
    ],
  },
  {
    prompt: "subarchitect",
    partials: [
      "`architect-bounds` (`proportion`)",
      "`architect-epic`",
      "`multirepo-note`",
      "`architect-body` (`architect-turn`, `plan-standard` (`plan-history`, `task-scope`, `task-size`), `architect-scope` (`plan-rules`, `calibration`), `architect-software` when `project_type` is `software`)",
      "`outcome`",
    ],
  },
  {
    prompt: "front",
    partials: [
      "`task-scope`",
      "`task-size`",
      "`plan-read-only`",
      "`calibration`",
      "`outcome`",
      "`task-frontmatter`",
      "`front-file`",
      "`front-turn`",
    ],
  },
  {
    prompt: "front-type",
    partials: [
      "`plan-read-only`",
      "`task-frontmatter`",
      "`calibration`",
      "`outcome`",
      "`front-file`",
      "`front-turn`",
    ],
  },
  {
    prompt: "infra",
    partials: ["`plan-read-only`", "`calibration`", "`outcome`"],
  },
  {
    prompt: "intent",
    partials: ["`calibration`", "`outcome`"],
  },
  {
    prompt: "pm",
    partials: [
      "`task-scope`",
      "`task-contract`",
      "`task-size`",
      "`plan-read-only`",
      "`proportion`",
      "`spike-report-general`",
      "`calibration`",
      "`outcome`",
      "`task-frontmatter`",
      "`multirepo-note`",
    ],
  },
  {
    prompt: "implementer",
    partials: [
      "`cleanliness-revision`",
      "`implementer-body` (`task-scope`, `task-contract`)",
      "`repo-worktrees` (`multirepo-note`)",
      "`clean-code`",
      "`scope` (`plan-read-only`)",
      "`calibration`",
      "`outcome`",
    ],
  },
  {
    prompt: "qa",
    partials: [
      "`implementer-body` (`task-scope`, `task-contract`)",
      "`qa-acceptance` (`qa-slow-overlay`)",
      "`qa-turn` (`repo-worktrees` (`multirepo-note`))",
    ],
  },
  {
    prompt: "browser-qa",
    partials: [
      "`implementer-body` (`task-scope`, `task-contract`)",
      "`browser-tests`",
      "`qa-acceptance` (`qa-slow-overlay`)",
      "`qa-turn` (`repo-worktrees` (`multirepo-note`))",
    ],
  },
  {
    prompt: "reviewer",
    partials: [
      "`<author>-body` (`implementer-body` by default, with `task-scope` and `task-contract`)",
      "`review-<author>` duties (`proportion`)",
      "`review-<author>-turn` inputs",
      "`repo-worktrees` (`multirepo-note`)",
      "`verdict`",
    ],
  },
  {
    prompt: "review-architect",
    partials: [
      "`architect-assignment` (`architect-bounds` (`proportion`))",
      "`architect-body` (`architect-turn`, `plan-standard` (`plan-history`, `task-scope`, `task-size`), `architect-scope` (`plan-rules`, `calibration`), `architect-software` when `project_type` is `software`)",
      "`finding-standards`",
      "`outcome`",
    ],
  },
  {
    prompt: "codereview",
    partials: ["`calibration`", "`outcome`"],
  },
  {
    prompt: "architect-review-return",
    partials: [
      "`architect-assignment` (`architect-bounds` (`proportion`))",
      "`plan-review-marks`",
      "`calibration`",
      "`outcome`",
    ],
  },
  {
    prompt: "digest",
    partials: ["`calibration`", "`outcome`"],
  },
  {
    prompt: "steward",
    partials: [
      "`clean-code`",
      "`calibration`",
      "`outcome`",
      "`repo-worktrees` (`multirepo-note`)",
    ],
  },
  {
    prompt: "tester",
    partials: ["`calibration`", "`outcome`"],
  },
  {
    prompt: "plan-checker",
    partials: ["`proportion`", "`calibration`", "`outcome`"],
  },
  {
    prompt: "decider",
    partials: [
      "the pending signal's `decider-signal-<key>` glossary line",
      "the pending signal's `decider-verdict-<key>` approve/changes text",
      "`finding-standards`",
      "`calibration` (`remarkable`)",
      "`outcome`",
      "`worktree-git`",
      "`repo-worktrees` (`multirepo-note`)",
    ],
  },
  {
    prompt: "pack-preparer",
    partials: ["`calibration`", "`outcome`"],
  },
  {
    prompt: "scout",
    partials: ["`plan-read-only`", "`calibration`", "`outcome`"],
  },
];

/** The shared fragments every prompt composes instead of restating. */
export const SHARED_DEFINITIONS =
  "The shared definitions exist once as partials: `scope` (the predicted-area rule: out-of-area judgement, upscope condition; includes `plan-read-only`), `plan-read-only` (the plan, intent, other task files and records are read-only), `task-scope` (the trivial/task/bigger class definitions and that a class changes only by escalation; included by `front`, `plan-standard`, `pm`, `implementer-body` and `adjudicator`), `task-contract` (the task contract: attached concerns and small defects in the changed code are in scope, a broad done-when finishes as exhausted with evidence, a milestone limit is soft when a better solution exists within the goal and the deviation is reported, reviewers judge the goal; included by `implementer-body` and `pm`), `proportion` (prescribe only what must hold, and match the done-when to the work; a formality the work does not require is the defect; included by `architect-bounds`, `pm`, `plan-checker`, `review-implementer` and `adjudicator`), `task-size` (what one task is: one implementer session, one seam, one reviewable diff, one done-when, and the split/merge criteria; included by `front`, `plan-standard` and `pm`), `calibration` (concerns and calibration, with `remarkable` inside it), `outcome` (the outcome contract, with a filled example and its alternative rendered from the kernel outcome schema), `task-frontmatter` (the task-file frontmatter shape rendered from the kernel task schema, plus the configured task types and tiers; included by the authoring roles), `clean-code` (the code standard; the repo layer's `codingRules` file replaces its content per repo while the fragment name stays fixed, so implementer, QA, reviewer, steward and adjudicator prompts render the same rule text through their shared bodies), `remarkable` (the remarkable definition), `finding-standards` (the no-praise, no-restating, no-taste rule and \"a plausible diff is not evidence\", shared by the reviews), `no-manufactured-findings` (approving is normal; included by the implementer review, its last call and the adjudicator), `worktree-git` (run git as `git -C <worktree>`; cited paths are relative to it; included by the reviewer, adjudicator, decider and architect review), `self-report-distrust` (self-reports are hypotheses to falsify; included by the architect bounds and the plan-checker), `fix-dispositions-round-one` (what round 1 of the fix dispositions carries; included by the QA turn and the implementer review turn), `qa-acceptance` (the acceptance duties and verdicts the code QA and browser QA share), `qa-slow-overlay` (the slow-suite listing and risk-prioritized slow-testing ask, included by `qa-acceptance` only when `slow_gates` is not empty), `qa-turn` (the turn block those two QA prompts share), `browser-tests` (the browser-surface turn the browser QA adds before the code QA), `plan-review-marks` (the plan-review mark meaning, shared by the architect's turn and return), `plan-history` (merged work is history: what a merged bullet collapses to; included by `plan-standard`), `spike-report-general` (what a spike's done-when says; included by `pm` and `architect-body`), `reject-merge` (the adjudicator's reject condition: the diff must not merge; included by `adjudicator`), `base-gates-record` (the base tree's recorded gate result and that an unlisted failure belongs to the task; included by `implementer`, `adjudicator-turn` and `review-implementer-turn`), `diff-range-all-rounds` (the diff-range turn line; included by the two review turns), `bullet-delete-cancels` (a deleted plan bullet cancels nothing; included by `plan-standard` and `pm`), `never-change-checkout` (included by `front`, `front-type` and `scout`), `no-other-work` (the repair asks' closing line), `verdict` (which step each of `verdict` and `decision` belongs to, for review and architect steps) `author-prompt` (the author's prompt for a judge that is not the diff reviewer: a framing line over `implementer-body`; included by `adjudicator` and the self-improve status and codebase reviews) and the role bodies `implementer-body` and `architect-body` (everything before the role's turn block; a reviewer includes its author's body by role name, so the plan review reuses the reviewer template over `architect-body`).";

/** How the architect's body is split into fragments other roles reuse. */
export const ARCHITECT_BODY_FRAGMENTS =
  "The architect's body is assembled from fragments so a reviewer and a subarchitect share the whole body: `architect-bounds` (the bounds, with `proportion` inside), `architect-turn` (the consult's turn order, completeness check, stop decision and plan edit), `plan-standard` (what the plan carries and its granularity, with `plan-history`, `task-scope` and `task-size`), `plan-rules` (debt, parked work and ADRs) and `architect-scope` (tiers and calibration, with `plan-rules` inside) and `architect-software` (the software project-type responsibilities, rendered only when `project_type` is `software`). `architect-body` is that shared body plus `outcome`; `architect-assignment` adds the top architect's role line before the bounds. `architect-goal` adds the top's scope (the whole goal, the register at depth 2, steers), and `architect-epic` adds the subarchitect's epic scope and upward brief. The plan reviewer includes `architect-assignment` and the whole `architect-body`; the architect's return includes `architect-assignment`.";

/** The calibration partial's config-replacement rule. */
export const CALIBRATION_PARTIAL =
  "`calibration` is the default calibration partial. The process config may replace its content per repo; the prompt template does not change.";

/** Renderer defaults: supplied by the library, never passed by turn code. */
export const RENDERER_DEFAULTS =
  "Renderer defaults live outside any `This turn` block and the renderer supplies them, so turn code does not pass them: `validate_cmd` (the running build's absolute `bun <build>/bin/factory.ts validate`, stable only within one checkout), `outcome_schema` (a filled outcome YAML example and its alternative rendered from the task type's kernel output schema, or the QA step's own schema, and narrowed to the fields the step delivers, in the `outcome` partial), `task_frontmatter` (the frontmatter YAML skeleton rendered from the kernel task schema, in the `task-frontmatter` partial), `task_types` (configured task types, one block per group in config order: the group's when-to-issue line, then its types with the flow, kind, output schema, nogit/promote flags and use-when each supplies, from the process config), `tiers` (run-config alias names in config order; `default` is kernel vocabulary for no tier override and stays literal), `depth` (`1` until the hierarchy config names `2`), `project_type` (the process config's `projectType` value; empty when unset, which renders the domain-neutral architect body), `subagents` (the architect alias harness's `Caps.subagents`; `none` is the harness-generic default, and the steered hierarchy passes `steer` so only a steering harness renders the omp tool instructions), `author` (the reviewer's author role; it selects the `<role>-body` and `review-<role>` fragments), `multirepo_note` (the one-line cwd note naming the selected backend and its short doc; empty on a one-repo project, and overridden empty on a spike, research or PoC task) and `checks_result`/`checks_tree`/`checks_log` (the latest checks record's result, tree and log; a render with no checks record gets `no checks run`, `unknown` and `unknown`), and `base_gates` (the base tree's recorded gate result; a render with no base record gets `not recorded`, never a clean base) and `slow_gates` (the slow gates the QA overlay lists; empty without a slow gate or while the mode is `off`, which omits the overlay). `author` defaults to `implementer`; the plan-review turn overrides it with `architect`. `class_types` is a turn-supplied variable above the block: the front's type follow-up turns them into a task-file type from the process config, the same types the validator enforces. The turn code supplies its own narrowed `outcome_schema` from the step's prompt, expectation and schema, so the role prompt and its repair ask show the same examples.";

function variableLine(variable: PromptVariable): string {
  return `- \`${variable.name}\` — ${variable.meaning}`;
}

/** Renders `prompts/VARIABLES.md`: one unpadded line per variable. */
export function renderPromptVariables(): string {
  const sections: string[] = [
    "# Prompt variables",
    TEMPLATE_SYNTAX,
    "## Prompts and their partials",
    PROMPT_COMPOSITIONS.map(
      (composition) =>
        `- \`${composition.prompt}\` — ${composition.partials.join(", ")}`,
    ).join("\n"),
    SHARED_DEFINITIONS,
    ARCHITECT_BODY_FRAGMENTS,
    CALIBRATION_PARTIAL,
    RENDERER_DEFAULTS,
  ];
  for (const page of PROMPT_VARIABLES) {
    const pageSections = [`## ${page.file}`];
    if (page.intro) pageSections.push(page.intro);
    const variables = pageVariables(page);
    if (variables.length > 0)
      pageSections.push(variables.map(variableLine).join("\n"));
    if (page.note) pageSections.push(page.note);
    sections.push(pageSections.join("\n\n"));
  }
  return `${sections.join("\n\n")}\n`;
}

/** Writes the rendered reference and returns its absolute path. */
export function writePromptVariables(file: string): string {
  const target = path.resolve(file);
  fs.writeFileSync(target, renderPromptVariables());
  return target;
}
