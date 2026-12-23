/** iteration-scope prompt variables. Aggregated, in scope order, by `../prompt-var-registry.ts`. */

import type { PromptVarDef } from "../prompt-var-types.js";

export const ITERATION_PROMPT_VARS: readonly PromptVarDef[] = [
  // iteration
  {
    name: "assessment_path",
    level: "iteration",
    meaning:
      "Path to the previous-run assessment file the assess step writes and the architect reads.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/iterations/1/assessment.md",
  },
  {
    name: "broken_artifacts",
    level: "iteration",
    meaning:
      "Quarantined artifacts a resume repair turn must still make readable, one `- ` line each; empty when none is broken.",
    sample:
      '- task file "beta.md" quarantined at tasks/quarantine/beta.md: missing frontmatter',
  },
  {
    name: "concerns_path",
    level: "iteration",
    meaning:
      "Absolute path of the prepared undisposed-concern list, empty when none.",
    sample: "dry-run concerns_path",
  },
  {
    name: "concerns_summary",
    level: "iteration",
    meaning:
      "One-line summary of the undisposed concern list, `none` when empty.",
    sample: "dry-run concerns_summary",
  },
  {
    name: "context_data_path",
    level: "iteration",
    meaning:
      "Path to this iteration's derived status JSON that the pack preparer reads.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/status.json",
  },
  {
    name: "digest_summary",
    level: "iteration",
    meaning:
      "One-line summary of this launch's `digest.md`, `none` when empty.",
    sample: "dry-run digest_summary",
  },
  {
    name: "epic_scoped",
    level: "iteration",
    meaning:
      "`true` for an epic's PM or subarchitect turn, `false` for the top.",
    sample: "dry-run epic_scoped",
  },
  {
    name: "epics_attributable",
    level: "iteration",
    meaning:
      "`true` when the top PM of a depth-2 goal may attribute a steer to epics, `false` otherwise.",
    sample: "dry-run epics_attributable",
  },
  {
    name: "existing_tasks_path",
    level: "iteration",
    meaning:
      "Absolute path of the prepared open-task status list, empty when none.",
    sample: "dry-run existing_tasks_path",
  },
  {
    name: "existing_tasks_summary",
    level: "iteration",
    meaning:
      "One-line summary of the open-task status list, `none` when empty.",
    sample: "dry-run existing_tasks_summary",
  },
  {
    name: "finding_count",
    level: "iteration",
    meaning:
      "Total number of findings this review round must mark, every number `1..finding_count` appearing once.",
    sample: "1",
  },
  {
    name: "gate_record_path",
    level: "iteration",
    meaning:
      "Path to the `end.yaml` of the newest record that ran gates, `none recorded` when no gate has run.",
    sample:
      "/home/slava/aiexp/.factory-worktrees/agentic-swarm/agentic-swarm-20c98a06/.records/dry-run/dry-run-checks",
  },
  {
    name: "iteration",
    level: "iteration",
    meaning: "1-based number of the current launch iteration.",
    sample: "1",
  },
  {
    name: "launch_id",
    level: "iteration",
    meaning: "Identifier of the previous launch being summarised.",
    sample: "dry-run",
  },
  {
    name: "live_steer",
    level: "iteration",
    meaning:
      "A steer that arrived mid-turn, carried whole by its cause message.",
    sample: "dry-run live_steer",
  },
  {
    name: "mode",
    level: "iteration",
    meaning:
      "PM turn mode: `plan`, `steer`, `stall`, `concerns`, or `plan-check`.",
    sample: "plan",
  },
  {
    name: "open_concerns_path",
    level: "iteration",
    meaning:
      "Absolute path of the prepared open-concern batch for the checker, empty when none.",
    sample: "dry-run open_concerns_path",
  },
  {
    name: "open_concerns_summary",
    level: "iteration",
    meaning: "One-line summary of the open-concern batch, `none` when empty.",
    sample: "dry-run open_concerns_summary",
  },
  {
    name: "pass",
    level: "iteration",
    meaning:
      "Hierarchy consult pass: `report` before the top's turn, `direction` on the top-down consult after it, `parallel` at a dispatch wave end.",
    sample: "dry-run pass",
  },
  {
    name: "plan_checks",
    level: "iteration",
    meaning:
      "Plan-checker follow-ups for this iteration, one entry per slug, `none` except on a plan-check turn.",
    sample: "none",
  },
  {
    name: "plan_diff_path",
    level: "iteration",
    meaning:
      "Absolute path of the prepared plan diff against the previous derived plan, empty when unchanged or missing.",
    sample: "dry-run plan_diff_path",
  },
  {
    name: "plan_diff_summary",
    level: "iteration",
    meaning: "One-line summary of the plan diff, `none` when empty.",
    sample: "dry-run plan_diff_summary",
  },
  {
    name: "plan_notes",
    level: "iteration",
    meaning: "Numbered plan notes following the technical findings, or `none`.",
    sample: "none",
  },
  {
    name: "ladder_reasons",
    level: "iteration",
    meaning:
      "Reasons the hierarchy ladder escalated this turn, one `- ` line per reason, `none` when it did not.",
    sample: "- dry-run ladder reason",
  },
  {
    name: "pm_edit_rules",
    level: "iteration",
    meaning:
      "The PM edit rules for this turn's mode from the one rule table the validator enforces, one `- [pm/<id>] <rule>` line per rule.",
    sample: "dry-run pm_edit_rules",
  },
  {
    name: "pm_mode",
    level: "iteration",
    meaning:
      "Which PM mode section this turn renders: `derive`, `steer`, `stall`, `concerns`, `stall-concerns`, or `plan-check`.",
    sample: "derive",
  },
  {
    name: "repair_turn",
    level: "iteration",
    meaning: "1-based number of this resume repair turn.",
    sample: "1",
  },
  {
    name: "repair_turns",
    level: "iteration",
    meaning:
      "Resume repair turns the launch allows (`limits.resumeRepairTurns`).",
    sample: "2",
  },
  {
    name: "reviewers",
    level: "iteration",
    meaning: "The reviewer aliases that delivered the findings this iteration.",
    sample: "plan-reviewer",
  },
  {
    name: "stalls",
    level: "iteration",
    meaning:
      "This iteration's undecided parks, one entry per slug with cause, records, branch and spent turns, `none` except on a stall turn.",
    sample: "none",
  },
  {
    name: "steer_path",
    level: "iteration",
    meaning:
      "Absolute path of the pending steer file, empty when there is none.",
    sample: "dry-run steer_path",
  },
  {
    name: "steer_summary",
    level: "iteration",
    meaning:
      "One-line summary of the pending steer (id plus its first line), `none` when none.",
    sample: "dry-run steer_summary",
  },
  {
    name: "steers_path",
    level: "iteration",
    meaning:
      "Absolute path of the prepared full pending steer text, empty when there is none.",
    sample: "dry-run steers_path",
  },
  {
    name: "steers_index",
    level: "iteration",
    meaning:
      "Pending steers as an index of `- id (file): first line` entries, `none` when empty.",
    sample: "none",
  },
  {
    name: "subarchitects",
    level: "iteration",
    meaning:
      "One row per selected epic: epic id, agent `subarchitect`, and the exact spawn name the script steers.",
    sample: "- epic `dry-run` — agent `subarchitect`, name `subarchitect-1`",
  },
  {
    name: "task_changes_path",
    level: "iteration",
    meaning:
      "Absolute path of the prepared open-task change list since the last accepted derive turn, empty when none.",
    sample: "dry-run task_changes_path",
  },
  {
    name: "task_changes_summary",
    level: "iteration",
    meaning:
      "One-line summary of the open-task change list, `none` when empty.",
    sample: "dry-run task_changes_summary",
  },
  {
    name: "task_count",
    level: "iteration",
    meaning: "Number of open and ready tasks in the goal at this iteration.",
    sample: "24",
  },
  {
    name: "technical_findings_path",
    level: "iteration",
    meaning:
      "Absolute path of the prepared numbered technical findings, empty when none.",
    sample: "dry-run technical_findings_path",
  },
  {
    name: "technical_findings_summary",
    level: "iteration",
    meaning: "One-line summary of the technical findings, `none` when empty.",
    sample: "dry-run technical_findings_summary",
  },
  {
    name: "turn",
    level: "iteration",
    meaning:
      "Whether this is a new goal's `first` turn, a `relaunch`, or an ordinary `boundary` turn.",
    sample: "boundary",
  },
];
