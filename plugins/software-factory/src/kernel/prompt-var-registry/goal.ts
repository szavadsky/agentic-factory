/** goal-scope prompt variables. Aggregated, in scope order, by `../prompt-var-registry.ts`. */

import type { PromptVarDef } from "../prompt-var-types.js";

export const GOAL_PROMPT_VARS: readonly PromptVarDef[] = [
  // goal
  {
    name: "checkout",
    level: "goal",
    meaning: "Path to the goal's stable checkout (the integration worktree).",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/checkout",
  },
  {
    name: "class_path",
    level: "goal",
    meaning:
      "Path to the goal's `class.yaml` classification file beside the plan.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/class.yaml",
  },
  {
    name: "code_map_path",
    level: "goal",
    meaning:
      "Absolute path to the goal's code map, written by the bigger-goal scout step and read by the front.",
    sample: "dry-run code_map_path",
  },
  {
    name: "digest_out_path",
    level: "goal",
    meaning:
      "Path where this iteration's digest must be written, where the script has already written its cost-and-turn table.",
    sample: "",
  },
  {
    name: "digest_path",
    level: "goal",
    meaning: "Path to the previous launch's digest, empty on a first launch.",
    sample: "",
  },
  {
    name: "digest_rel",
    level: "goal",
    meaning: "Goal-relative path to this iteration's `digest.md`.",
    sample: "iterations/1/digest.md",
  },
  {
    name: "epic",
    level: "goal",
    meaning: "The epic name this turn serves, empty for the top-level context.",
    sample: "dry-run-epic",
  },
  {
    name: "goal_dir",
    level: "goal",
    meaning:
      "Path to the goal directory holding the plan, tasks, mailbox and iterations.",
    sample: "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run",
  },
  {
    name: "holds_dir",
    level: "goal",
    meaning:
      "Directory holding one `<id>.yaml` hold file per steer or concern.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/mailbox/holds",
  },
  {
    name: "infra_path",
    level: "goal",
    meaning:
      "Path of the `infra.yaml` this turn writes, naming each gate's command, tier and observed status.",
    sample: "dry-run infra_path",
  },
  {
    name: "intent_path",
    level: "goal",
    meaning: "Path to the goal's `intent.md`.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/intent.md",
  },
  {
    name: "outcome_path",
    level: "goal",
    meaning: "Path where this turn's outcome file must be written.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/outcome.yaml",
  },
  {
    name: "pack_path",
    level: "goal",
    meaning:
      "Path to this iteration's (or epic's) context pack; empty when the turn runs before the pack is written.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/pack.md",
  },
  {
    name: "parent_plan_path",
    level: "goal",
    meaning:
      "Path to the top architect's `plan.md`, read-only to a subarchitect.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/plan.md",
  },
  {
    name: "plan_path",
    level: "goal",
    meaning:
      "Path to the current plan file (the goal's `plan.md`, or an epic's plan).",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/plan.md",
  },
  {
    name: "plans",
    level: "goal",
    meaning:
      "Active plans this turn owns or checks, one `- goal: <path>` or `- epic <epic>: <path>` line each.",
    sample:
      "- goal: /home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/plan.md",
  },
  {
    name: "records_dir",
    level: "goal",
    meaning: "Path to the kernel records root outside the goal directory.",
    sample:
      "/home/slava/aiexp/.factory-worktrees/agentic-swarm/agentic-swarm-20c98a06/.records/dry-run",
  },
  {
    name: "schemas_dir",
    level: "goal",
    meaning:
      "Directory holding the JSON Schema file for every kernel-owned artifact and each narrowed outcome contract.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/schemas",
  },
  {
    name: "tasks_dir",
    level: "goal",
    meaning: "Directory holding one `<slug>.md` task file per task.",
    sample: "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/tasks",
  },
  {
    name: "transcripts_dir",
    level: "goal",
    meaning: "Path to the session transcripts directory outside the repo.",
    sample:
      "/home/slava/aiexp/agentic-swarm/.factory/artifacts/dry-run/transcripts",
  },
];
