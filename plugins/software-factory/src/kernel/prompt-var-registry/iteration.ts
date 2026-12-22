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
    name: "concerns",
    level: "iteration",
    meaning:
      "Undisposed concerns no concern turn has judged yet, plus the debts to close or own, one per line.",
    sample: "none",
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
    name: "digest",
    level: "iteration",
    meaning: "Trimmed markdown content of this launch's `digest.md`.",
    sample: "# Launch digest\n\nNo findings.",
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
    name: "existing_tasks",
    level: "iteration",
    meaning:
      "Open task files as `- slug | status | hash | deps: a,b` lines (`none` when no open task), so a turn never re-issues an open slug; closed tasks are history in the pack.",
    sample: "none",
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
    name: "mode",
    level: "iteration",
    meaning:
      "PM turn mode: `plan`, `steer`, `stall`, `concerns`, or `plan-check`.",
    sample: "plan",
  },
  {
    name: "open_concerns",
    level: "iteration",
    meaning:
      "One batch (blocking first, then oldest) of undisposed concerns sent to this checker plus open debt, with id, kind, calibration, source and holds, a held-back count when more remain, `none` when empty; disposed concerns leave the prompt and stay in the pack and records.",
    sample: "dry-run open_concerns",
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
    name: "plan_diff",
    level: "iteration",
    meaning:
      "Diff of the plan keyed by task slug against the previous derived plan, `none` on the first iteration or when the previous plan is missing.",
    sample: "dry-run plan_diff",
  },
  {
    name: "plan_notes",
    level: "iteration",
    meaning: "Numbered plan notes following the technical findings, or `none`.",
    sample: "none",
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
    name: "steer",
    level: "iteration",
    meaning:
      "The single pending steer as `- <id> (<relPath>):` plus its full indented text, `none` when there is none.",
    sample: "none",
  },
  {
    name: "steers",
    level: "iteration",
    meaning:
      "Pending steers as `- id (file):` lines with their full indented text, `none` when empty.",
    sample: "none",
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
    name: "task_changes",
    level: "iteration",
    meaning:
      "Open-task changes since the last accepted derive turn as annotated `- slug | status | hash | deps: a,b` lines (added, status/deps/material changes, removed from open), `none` when unchanged; the full open list when no baseline is paired with the resumed session.",
    sample: "none",
  },
  {
    name: "task_count",
    level: "iteration",
    meaning: "Number of open and ready tasks in the goal at this iteration.",
    sample: "24",
  },
  {
    name: "technical_findings",
    level: "iteration",
    meaning: "Numbered technical findings `1..N`, or `none`.",
    sample: "1. sample technical finding",
  },
  {
    name: "turn",
    level: "iteration",
    meaning:
      "Whether this is a new goal's `first` turn, a `relaunch`, or an ordinary `boundary` turn.",
    sample: "boundary",
  },
];
