/** turn-scope prompt variables. Aggregated, in scope order, by `../prompt-var-registry.ts`. */

import type { PromptVarDef } from "../prompt-var-types.js";

export const TURN_PROMPT_VARS: readonly PromptVarDef[] = [
  // turn
  {
    name: "alias",
    level: "turn",
    meaning: "The alias (harness/model selection) running this turn's rung.",
    sample: "pm",
  },
  {
    name: "annotate",
    level: "turn",
    meaning:
      "`true` when an intent triage turn adds `[[Slug]]` annotations in place, `false` on a steer turn.",
    sample: "dry-run annotate",
  },
  {
    name: "base_gates",
    level: "turn",
    meaning:
      "The base tree's recorded gate result — commit plus `green`, the pre-existing failing checks, or `not recorded` — one line per repo on a manifest project.",
    sample: "not recorded",
  },
  {
    name: "checks_log",
    level: "turn",
    meaning:
      "The latest checks record's directory, or `unknown` when there is no checks record.",
    sample: "unknown",
  },
  {
    name: "checks_result",
    level: "turn",
    meaning:
      "The latest checks record's failing-check text, `pass` when green, `no checks run` when there is no checks record.",
    sample: "no checks run",
  },
  {
    name: "checks_tree",
    level: "turn",
    meaning:
      "The checked tree's hash, or `unknown` when there is no checks record.",
    sample: "unknown",
  },
  {
    name: "cleanliness_revision",
    level: "turn",
    meaning:
      "`true` when this turn is a cleanliness revision turn, selecting the cleanliness-revision fragment.",
    sample: "false",
  },
  {
    name: "conflicts",
    level: "turn",
    meaning:
      "The conflicted paths in this merge, comma-separated, or `none` when the merge needs no resolution.",
    sample: "none",
  },
  {
    name: "context_map_cwd",
    level: "turn",
    meaning:
      "Working directory this turn's tools run in, named as the map's worktree entry point.",
    sample: "/goal/checkout",
  },
  {
    name: "context_map_instruction_section",
    level: "turn",
    meaning:
      "Section name carrying the complete rendered ask in the turn context map (`instruction`, or `full_instruction` when a prepared input already uses that name).",
    sample: "instruction",
  },
  {
    name: "context_map_path",
    level: "turn",
    meaning:
      "Absolute path of the published turn context map the instruction points to.",
    sample: "/goal/records/context-map-0123456789ab.md",
  },
  {
    name: "context_map_prompt",
    level: "turn",
    meaning: "Bare prompt name the turn's ask rendered from.",
    sample: "implementer",
  },
  {
    name: "context_map_section_names",
    level: "turn",
    meaning:
      "Comma-separated `§name` references to every section in the turn context map.",
    sample: "§instruction",
  },
  {
    name: "context_map_sections",
    level: "turn",
    meaning: "Rendered section index and bodies of the turn context map.",
    sample:
      "## Sections\n\n- §instruction — lines 1-3 (1-based inclusive), 18 bytes\n\n## instruction\n\nExample ask.",
  },
  {
    name: "context_map_step",
    level: "turn",
    meaning: "Step name of the turn that rendered the context map.",
    sample: "implement",
  },
  {
    name: "current_infra",
    level: "turn",
    meaning: "Contents of the existing `infra.yaml`, or `none` when absent.",
    sample: "dry-run current_infra",
  },
  {
    name: "deliverable",
    level: "turn",
    meaning:
      "The product this turn must deliver, as named by the process config or the step.",
    sample: "outcome",
  },
  {
    name: "done_allowed",
    level: "turn",
    meaning:
      "`true` when a bare `status: done` delivers with no verdict or decision required, else `false`.",
    sample: "true",
  },
  {
    name: "escalated",
    level: "turn",
    meaning:
      '`"true"` when this rung holds an escalated mandate, empty otherwise.',
    sample: "true",
  },
  {
    name: "findings",
    level: "turn",
    meaning:
      "The previous acceptance round's summary and findings for this task (or the latest acceptance or red-check handoff), empty before the first acceptance.",
    sample: "1. sample finding from the previous acceptance round",
  },
  {
    name: "fix_dispositions",
    level: "turn",
    meaning:
      "The current fix round's summary plus one numbered reply per prior finding or concern, empty in round 1 without a cleanliness revision.",
    sample: "",
  },
  {
    name: "fold_validity_ask",
    level: "iteration",
    meaning:
      "The validity ask a folded task's brief carries after its concern text, supplied verbatim by the kernel.",
    sample: "dry-run fold_validity_ask",
  },
  {
    name: "gate_log_path",
    level: "turn",
    meaning:
      "Path to the gate log of the red this branch must repair, `none` when no gate repair is needed.",
    sample: "dry-run gate_log_path",
  },
  {
    name: "gate_results",
    level: "turn",
    meaning:
      "One `- <gate>: green|red — <summary>` line per slow gate that ran, or `no slow gate ran`.",
    sample: "dry-run gate_results",
  },
  {
    name: "goal_head",
    level: "turn",
    meaning: "The goal branch head commit this turn resets the checkout to.",
    sample: "dry-run goal_head",
  },
  {
    name: "head_hash",
    level: "turn",
    meaning:
      "Commit hash at the head of the task branch after the latest turn.",
    sample: "1111111",
  },
  {
    name: "incident_evidence",
    level: "turn",
    meaning:
      "Gate timeout, cannot-start, or kernel-exception evidence for this incident turn, `none` during goal-start ingestion.",
    sample: "dry-run incident_evidence",
  },
  {
    name: "intent_edit_rules",
    level: "turn",
    meaning:
      "The intent turn's edit-scope rule from the one rule table: edit only the intent file, never the pointer note.",
    sample: "dry-run intent_edit_rules",
  },
  {
    name: "last_call",
    level: "turn",
    meaning:
      "`true` when this is the step's last acceptance, review or decide call, after which `changes` is refused.",
    sample: "false",
  },
  {
    name: "max_rounds",
    level: "turn",
    meaning:
      "This step's total acceptance or review calls: its change-request bound plus the last call.",
    sample: "3",
  },
  {
    name: "model",
    level: "turn",
    meaning: "Model ID behind the turn's alias.",
    sample: "dry-run-model",
  },
  {
    name: "name",
    level: "turn",
    meaning:
      "Assignment file basename under `bootstrap/assignments/<name>.md`.",
    sample: "dry-run",
  },
  {
    name: "outcome_schema_path",
    level: "iteration",
    meaning:
      "Absolute path of the JSON Schema file this turn's outcome is validated against: the step's narrowed `outcome-<contract>.schema.json`, or the generic `outcome.schema.json` when the step has no narrowed contract.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/schemas/outcome.schema.json",
  },
  {
    name: "pack_heading",
    level: "turn",
    meaning:
      "Review section heading appended to the pack (`Codebase review` or `Status review`).",
    sample: "dry-run pack_heading",
  },
  {
    name: "pending_merges",
    level: "turn",
    meaning:
      "One line per repo merge a task-local resolve turn must settle: repo, repo root, worktree, branch, integration head, and conflict paths relative to the worktree.",
    sample:
      "- repo `demo` (repo root `/repos/demo`): worktree `/wt/demo`, branch `factory-task/demo`, merge head `0000000`, conflicts: `clash.txt`",
  },
  {
    name: "pending_signal",
    level: "turn",
    meaning:
      "The raised signal as `<kind>: <evidence>`, the sentence the kernel would have parked with.",
    sample: "dry-run pending_signal",
  },
  {
    name: "remedy",
    level: "turn",
    meaning:
      "What a crashed turn's relaunch must change, from the crash's log evidence (`redirect-output`); empty when the crash named none.",
    sample: "redirect-output",
  },
  {
    name: "reason",
    level: "turn",
    meaning:
      "Why this turn runs: `relaunch` after an interruption, `fallback` for a continuing tier, or `trivial` in the front's session.",
    sample: "relaunch",
  },
  {
    name: "repair",
    level: "iteration",
    meaning:
      "The script validator's findings from the previous ask, empty on the first ask.",
    sample: "",
  },
  {
    name: "report_path",
    level: "turn",
    meaning:
      "Repo-relative path a spike commits its finding to, empty on a development or `nogit` task.",
    sample: "",
  },
  {
    name: "resume_note",
    level: "turn",
    meaning:
      "Follow-up notice for a relaunched or trivial turn naming the task branch and resume fragment, empty on a de-novo turn.",
    sample: "",
  },
  {
    name: "retry",
    level: "turn",
    meaning:
      '`"true"` when this rung is a fresh rolled-back retry, empty otherwise.',
    sample: "true",
  },
  {
    name: "review_id",
    level: "turn",
    meaning:
      "Review step id keying the architect's `statusReviewAnswers` (`codebasereview` or `statusreview`).",
    sample: "dry-run review_id",
  },
  {
    name: "review_label",
    level: "turn",
    meaning: "Review label for the pack pointer line (`codebase` or `status`).",
    sample: "dry-run review_label",
  },
  {
    name: "role",
    level: "turn",
    meaning:
      "Name of the prompt (role) whose turn missed its deliverable or settled no outcome.",
    sample: "implementer",
  },
  {
    name: "round",
    level: "turn",
    meaning:
      "1-based call number of this step's own acceptance or review budget.",
    sample: "1",
  },
  {
    name: "session_cwd",
    level: "turn",
    meaning: "Directory the resumed session's tools run in, on trivial turns.",
    sample: "/home/slava/aiexp/agentic-swarm/.factory/worktrees/dry-run",
  },
  {
    name: "signal_key",
    level: "turn",
    meaning:
      "Pending signal's key suffixing its `decider/signal/<key>` and `decider/verdict/<key>` fragments, empty when the turn has no signal.",
    sample: "gates-task",
  },
  {
    name: "summary",
    level: "turn",
    meaning: "Check summary naming the problem and the report path.",
    sample: "dry-run summary",
  },
  {
    name: "triage_note",
    level: "turn",
    meaning:
      "Front's note that the goal intent carries no `[[Slug]]` annotations, empty on a steer turn.",
    sample: "dry-run triage_note",
  },
  {
    name: "upscope_ask",
    level: "turn",
    meaning:
      "Standalone escalation ask for the last agent of a reviewer-less task, answered `upscope: yes|no`, empty otherwise.",
    sample: "",
  },
  {
    name: "upscope_raise",
    level: "turn",
    meaning:
      "The open upscope raise from an earlier round this fix round carries, as `round <n>: <summary>`, empty when none is open.",
    sample: "",
  },
  {
    name: "validate_invocation",
    level: "turn",
    meaning:
      "Applicable outcome validation command with the outcome path shell-quoted, empty when the turn has no validation.",
    sample: "bun bin/factory.ts validate /goal/outcome.yaml",
  },
];
