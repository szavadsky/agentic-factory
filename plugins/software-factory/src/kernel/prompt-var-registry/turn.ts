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
      "The base tree's recorded gate result — commit plus `green`, the pre-existing failing checks, or `not recorded` — one line per repo on a manifest project, preceded by the configured gates it did not run with the tester's last verdict on each.",
    sample: "not recorded",
  },
  {
    name: "changed_refs",
    level: "turn",
    meaning:
      "Referenced files changed since the owner's last delivered launch, one `path: diff file` line each; empty on a fresh session or when nothing changed.",
    sample:
      "- `/goal/plan.md`: `/goal/.folders/demo/0123456789ab/steps/architect/context/changes/1-plan.md.diff`",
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
    name: "conflicts",
    level: "turn",
    meaning:
      "The conflicted paths in this merge, comma-separated, or `none` when the merge needs no resolution.",
    sample: "none",
  },
  {
    name: "evidence_error",
    level: "turn",
    meaning:
      "Why the git evidence for lost goal changes could not be read, empty when it was read.",
    sample: "",
  },
  {
    name: "goal_commit",
    level: "turn",
    meaning:
      "Short hash of the goal commit whose change the task tree no longer carries.",
    sample: "1111111111",
  },
  {
    name: "goal_path",
    level: "turn",
    meaning:
      "Path of the goal change the task tree no longer carries, prefixed with its repository when there are several.",
    sample: "src/goal.ts",
  },
  {
    name: "launch_folder",
    level: "turn",
    meaning:
      "Absolute path of this turn's prepared launch folder (manifest, step files and validation command).",
    sample: "/goal/.folders/demo/0123456789ab",
  },
  {
    name: "launch_manifest",
    level: "turn",
    meaning: "Absolute path of the turn's launch-folder manifest.",
    sample: "/goal/.folders/demo/0123456789ab/manifest.yaml",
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
    name: "findings_path",
    level: "turn",
    meaning:
      "Absolute path of the prepared previous acceptance findings, empty before the first acceptance.",
    sample: "dry-run findings_path",
  },
  {
    name: "findings_summary",
    level: "turn",
    meaning:
      "One-line summary of the previous acceptance findings, `none` when empty.",
    sample: "dry-run findings_summary",
  },
  {
    name: "fix_dispositions",
    level: "turn",
    meaning:
      "The current fix round's summary plus one numbered reply per prior finding or concern, empty in round 1 without a cleanliness revision.",
    sample: "",
  },
  {
    name: "fold_validity_ask_path",
    level: "iteration",
    meaning:
      "Absolute path of the prepared validity ask a folded task's brief carries.",
    sample: "dry-run fold_validity_ask_path",
  },
  {
    name: "fold_validity_ask_summary",
    level: "iteration",
    meaning:
      "One-line validity ask a folded task's brief carries after its concern text.",
    sample: "dry-run fold_validity_ask_summary",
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
    name: "repair_path",
    level: "iteration",
    meaning:
      "Absolute path of the prepared script validator findings from the previous ask.",
    sample: "dry-run repair_path",
  },
  {
    name: "repair_summary",
    level: "iteration",
    meaning: "One-line summary of the validator findings, `none` when empty.",
    sample: "dry-run repair_summary",
  },
  {
    name: "repair_findings",
    level: "turn",
    meaning:
      "The validator findings that sent this ask back for repair, one `- ` line each.",
    sample: "- dry-run repair finding",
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
