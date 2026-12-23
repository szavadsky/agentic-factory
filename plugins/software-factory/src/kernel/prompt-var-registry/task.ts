/** task-scope prompt variables. Aggregated, in scope order, by `../prompt-var-registry.ts`. */

import type { PromptVarDef } from "../prompt-var-types.js";

export const TASK_PROMPT_VARS: readonly PromptVarDef[] = [
  // task
  {
    name: "base_hash",
    level: "task",
    meaning:
      "The commit hash the judged range starts at: the task's base, or the prior round's commit on a resumed acceptance or review.",
    sample: "0000000",
  },
  {
    name: "branch",
    level: "task",
    meaning: "The task branch this turn continues or merges, empty when none.",
    sample: "factory-task/dry-run",
  },
  {
    name: "delivery_shape",
    level: "task",
    meaning:
      "The task's delivery shape: `committed-report`, `nogit-report`, `development` or `nogit-development`, empty when the render knows no task.",
    sample: "development",
  },
  {
    name: "dep_findings_path",
    level: "task",
    meaning:
      "Absolute path of the prepared dependency findings, empty when the task has none.",
    sample: "dry-run dep_findings_path",
  },
  {
    name: "dep_findings_summary",
    level: "task",
    meaning: "One-line summary of the dependency findings, `none` when empty.",
    sample: "dry-run dep_findings_summary",
  },
  {
    name: "env_notes",
    level: "task",
    meaning:
      "This task file's environment notes as `- ` bullet lines, empty when it has none.",
    sample: "",
  },
  {
    name: "front_pack",
    level: "task",
    meaning:
      "Path to the front's context pack for a front-classified goal, empty when no front turn classified this task.",
    sample: "",
  },
  {
    name: "integration_head",
    level: "task",
    meaning:
      "Short hash of the current integration (goal) head this branch must absorb.",
    sample: "1111111",
  },
  {
    name: "milestone_limits",
    level: "task",
    meaning:
      "This task's milestone `limits:` line from the plan, empty when the task or milestone has none.",
    sample: "",
  },
  {
    name: "prior_concerns_path",
    level: "task",
    meaning:
      "Absolute path of the prepared prior task concerns, empty when none.",
    sample: "dry-run prior_concerns_path",
  },
  {
    name: "prior_concerns_summary",
    level: "task",
    meaning: "One-line summary of the prior task concerns, `none` when empty.",
    sample: "dry-run prior_concerns_summary",
  },
  {
    name: "prior_findings_path",
    level: "task",
    meaning:
      "Absolute path of the prepared prior acceptance or review findings, empty before the first acceptance.",
    sample: "dry-run prior_findings_path",
  },
  {
    name: "prior_findings_summary",
    level: "task",
    meaning:
      "One-line summary of the prior acceptance or review findings, `none` when empty.",
    sample: "dry-run prior_findings_summary",
  },
  {
    name: "task_path",
    level: "task",
    meaning: "Path to this task's file (frontmatter plus brief).",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/tasks/dry-run.md",
  },
  {
    name: "worktree",
    level: "goal",
    meaning:
      "Path to the worktree this turn works in: the task worktree, or the goal checkout for a plan review.",
    sample: "/home/slava/aiexp/agentic-swarm/.factory/worktrees/dry-run",
  },
  {
    name: "worktrees",
    level: "task",
    meaning:
      "Every repo's task worktree as `<repo id>: <path>`, comma-separated, empty on a one-repo project.",
    sample: "",
  },
];
