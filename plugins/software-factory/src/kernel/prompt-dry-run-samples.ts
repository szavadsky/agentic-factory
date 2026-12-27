/** Representative sample values for dry-run prompt renders. */

import path from "node:path";
import { preparedContextVarNames } from "./agent/prepared-context.js";
import { resolveArtifactRoot, resolveRoots } from "./config.js";
import { goalSchemasDir } from "./outcome-schemas.js";
import { configPromptVars } from "./prompt-config-vars.js";
import { packageArtifactVars } from "./prompt-contract-config.js";
import { PROMPT_VARS } from "./prompt-var-registry.js";
import type { PromptLibrary } from "./prompts-types.js";
import { sagaReminderVar } from "./saga-reminder.js";
import type { ConfigBundle, LaunchTarget } from "./types.js";

/**
 * Non-path samples live in prompt-var-registry.ts (PROMPT_VARS); this keeps
 * only values computed from the launch target's artifacts/roots.
 */
function pathVars(
  goal: string,
  worktree: string,
  recordsRoot: string,
): Record<string, string> {
  const recordsDir = path.join(recordsRoot, path.basename(goal));
  return {
    intent_path: path.join(goal, "intent.md"),
    plan_path: path.join(goal, "plan.md"),
    checkout: path.join(goal, "checkout"),
    pack_path: path.join(goal, "pack.md"),
    assessment_path: path.join(goal, "iterations", "1", "assessment.md"),
    outcome_path: path.join(goal, "outcome.yaml"),
    task_path: path.join(goal, "tasks", "dry-run.md"),
    worktree,
    session_cwd: worktree,
    goal_dir: goal,
    records_dir: recordsDir,
    schemas_dir: goalSchemasDir(goal),
    transcripts_dir: path.join(goal, "transcripts"),
    tasks_dir: path.join(goal, "tasks"),
    class_path: path.join(goal, "class.yaml"),
    plans: `- goal: ${path.join(goal, "plan.md")}`,
    gate_record_path: path.join(recordsDir, "dry-run-checks"),
    holds_dir: path.join(goal, "mailbox", "holds"),
    parent_plan_path: path.join(goal, "plan.md"),
    context_data_path: path.join(goal, "status.json"),
  };
}

/**
 * The dry-run's task count: past the package default `sagaTaskCount`, so the
 * sample architect render exercises the reminder.
 */
const SAGA_SAMPLE_TASKS = 24;

/** Derived variables that have launch defaults but keep registry samples. */
const DERIVED_SAMPLE_VARS = [
  "steer_path",
  "steer_summary",
  "digest_summary",
  "ladder_reasons",
  "repair_findings",
];

/** Representative values for a dry-run render, config-derived where possible. */
export function sampleVars(
  configs: ConfigBundle,
  target: LaunchTarget,
  library: PromptLibrary,
  goal = path.join(resolveArtifactRoot(configs, target), "dry-run"),
): Record<string, string> {
  const roots = resolveRoots(configs, target);
  const worktree = path.join(target.configDir, "worktrees", "dry-run");
  // Samples live in prompt-var-registry.ts; a variable with a launch default
  // keeps that config-derived default instead of the registry sample.
  const registry = new Map(
    PROMPT_VARS.map((variable) => [variable.name, variable.sample]),
  );
  const samples: Record<string, string> = {};
  for (const variable of PROMPT_VARS) {
    if (!(variable.name in library.defaults))
      samples[variable.name] = variable.sample;
  }
  for (const name of [...preparedContextVarNames(), ...DERIVED_SAMPLE_VARS]) {
    const sample = registry.get(name);
    if (sample !== undefined) samples[name] = sample;
  }
  for (const [name, description] of Object.entries(packageArtifactVars())) {
    samples[name] = `dry-run ${name}: ${description}`;
  }
  return {
    ...samples,
    ...pathVars(goal, worktree, roots.recordsRoot),
    ...configPromptVars(configs),
    reviewers: configs.process.architecture.reviewers.join(", "),
    saga_reminder: sagaReminderVar(
      library,
      SAGA_SAMPLE_TASKS,
      configs.process.sagaTaskCount,
    ),
  };
}
