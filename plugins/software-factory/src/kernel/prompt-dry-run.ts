/** Renders every prompt a loaded config can run, without launching a turn. */

import fs from "node:fs";
import path from "node:path";
import { asLaunchTarget, resolveArtifactRoot, resolveRoots } from "./config.js";
import { renderTurnMap } from "./agent/turn-map.js";
import {
  DRY_RUN_RENDER_TARGETS,
  KERNEL_TURN_PROMPTS,
  RAW_PROMPTS,
  RENDERED_TURN_PROMPTS,
} from "./prompt-dry-run-names.js";
import { FRONT_TYPE_PROMPT, frontClassTypesVar } from "./front-type.js";
import { outcomeExampleVar } from "./outcome-example.js";
import {
  architectStepOutcomeSchema,
  KERNEL_TURN_STEPS,
  kernelStepOutcomeContract,
  promptFlowStepOutcomeContract,
  type StepOutcomeContract,
} from "./outcome.js";
import { goalSchemasDir, outcomeSchemaPathFor } from "./outcome-schemas.js";

import { loadPrompts } from "./prompts.js";
import { PROMPT_VARS } from "./prompt-var-registry.js";
import { resolveRoleAlias } from "./role-alias.js";
import { sagaReminderVar } from "./saga-reminder.js";
import { DEFAULT_HIERARCHY_DEPTH, outcomeSchema } from "./types.js";
import type {
  ArchitectureFlow,
  ConfigBundle,
  LaunchTarget,
  PmFlowStep,
} from "./types.js";
import type { PromptRender } from "./prompt-types.js";

/** Adds a step's prompt, repair ask and unfinished-turn ask; script-only steps name none. */
function addPrompt(
  names: Set<string>,
  prompt: string | undefined,
  repairPrompt: string | undefined,
  unfinishedPrompt?: string,
): void {
  if (prompt !== undefined) names.add(prompt);
  if (repairPrompt !== undefined) names.add(repairPrompt);
  if (unfinishedPrompt !== undefined) names.add(unfinishedPrompt);
}

/** Every prompt an architecture flow's steps can render. */
export function architectureFlowPromptNames(
  flows: ArchitectureFlow[],
): Set<string> {
  const names = new Set<string>();
  for (const flow of flows) {
    for (const step of flow.steps) {
      addPrompt(names, step.prompt, step.repairPrompt, step.unfinishedPrompt);
    }
  }
  return names;
}

/** Every prompt a PM flow's custom steps can render. */
export function pmFlowPromptNames(steps: readonly PmFlowStep[]): Set<string> {
  const names = new Set<string>();
  for (const step of steps) {
    addPrompt(names, step.prompt, step.repairPrompt, step.unfinishedPrompt);
  }
  return names;
}

/** A step or turn's three prompt names: first ask, repair ask, unfinished ask. */
interface PromptOwner {
  prompt?: string;
  repairPrompt?: string;
  unfinishedPrompt?: string;
}

/** Visits every step and turn the config gives a prompt. */
function eachPromptOwner(
  configs: ConfigBundle,
  visit: (owner: PromptOwner) => void,
): void {
  const { process } = configs;
  for (const flow of [
    ...Object.values(process.flows),
    ...(process.architecture.flows ?? []),
  ]) {
    for (const step of flow.steps) visit(step);
  }
  for (const turn of Object.values(process.boundary)) visit(turn);
  for (const owner of [
    process.architecture.planReview,
    process.architecture.planReturn,
    process.hierarchy?.subarchitect,
  ]) {
    if (owner) visit(owner);
  }
  for (const step of process.pm?.steps ?? []) visit(step);
}

/** Adds every prompt name the config gives a step or turn, plus the process repair default. */
function addConfiguredPrompts(names: Set<string>, configs: ConfigBundle): void {
  eachPromptOwner(configs, (owner) =>
    addPrompt(names, owner.prompt, owner.repairPrompt, owner.unfinishedPrompt),
  );
  names.add(configs.process.repairPrompt ?? "delivery-repair");
}

/** Bare prompt names whose runtime asks the turn map wraps. */
function mappedPromptNames(configs: ConfigBundle): Set<string> {
  const names = new Set<string>(KERNEL_TURN_PROMPTS);
  addConfiguredPrompts(names, configs);
  return names;
}

/** Every prompt the dry run renders: turn prompts, raw fragments and map layers. */
function promptNamesForConfig(configs: ConfigBundle): string[] {
  const names = new Set<string>([...RENDERED_TURN_PROMPTS, ...RAW_PROMPTS]);
  addConfiguredPrompts(names, configs);
  return [...names].sort();
}

/** Whether this owner's first, repair or unfinished ask is the named render. */
function ownsPrompt(owner: PromptOwner, name: string): boolean {
  return [owner.prompt, owner.repairPrompt, owner.unfinishedPrompt].includes(
    name,
  );
}

/** The first step id that owns a prompt name, falling back to the name itself. */
function promptStepOf(configs: ConfigBundle, name: string): string {
  const { process } = configs;
  const owners: [string, PromptOwner | undefined][] = [
    ...Object.values(process.flows).flatMap((flow) =>
      flow.steps.map((step) => [step.id, step] as [string, PromptOwner]),
    ),
    ...(process.architecture.flows ?? []).flatMap((flow) =>
      flow.steps.map((step) => [step.id, step] as [string, PromptOwner]),
    ),
    ...Object.entries(process.boundary),
    ["planreview", process.architecture.planReview],
    ["planreturn", process.architecture.planReturn],
    ["subarchitect", process.hierarchy?.subarchitect],
    ...(process.pm?.steps ?? []).map(
      (step) => [step.id, step] as [string, PromptOwner],
    ),
  ];
  for (const [id, owner] of owners) {
    if (owner && ownsPrompt(owner, name)) return id;
  }
  return name;
}

/** Every prompt a turn renders as its repair or no-outcome reminder ask. */
function repairPromptNames(configs: ConfigBundle): Set<string> {
  const names = new Set<string>([
    configs.process.repairPrompt ?? "delivery-repair",
  ]);
  eachPromptOwner(configs, (owner) => {
    if (owner.repairPrompt !== undefined) names.add(owner.repairPrompt);
    if (owner.unfinishedPrompt !== undefined) names.add(owner.unfinishedPrompt);
  });
  return names;
}

/**
 * The role prompt and expectation a render's filled outcome must show. A step's
 * repair and unfinished asks show the same example as its first ask; the
 * shared process repair default has no step, so it keeps the `any` contract.
 */
interface PromptOutcome {
  /** The step's role prompt; repair and unfinished asks reuse its example. */
  prompt: string;
  contract: StepOutcomeContract;
}

function taskFlowPromptOutcome(
  process: ConfigBundle["process"],
  name: string,
): PromptOutcome | undefined {
  const matched = promptFlowStepOutcomeContract(process, (step) =>
    ownsPrompt(step, name),
  );
  if (!matched) return undefined;
  return {
    prompt: matched.prompt ?? name,
    contract: matched.contract,
  };
}

function boundaryPromptOutcome(
  process: ConfigBundle["process"],
  name: string,
): PromptOutcome | undefined {
  for (const [id, turn] of Object.entries(process.boundary)) {
    if (ownsPrompt(turn, name) && Object.hasOwn(KERNEL_TURN_STEPS, id)) {
      const contract = kernelStepOutcomeContract(
        id as keyof typeof KERNEL_TURN_STEPS,
      );
      return {
        prompt: turn.prompt,
        contract,
      };
    }
  }
  return undefined;
}

function architecturePromptOutcome(
  process: ConfigBundle["process"],
  name: string,
): PromptOutcome | undefined {
  const architecture = [
    ["planreview", process.architecture.planReview],
    ["planreturn", process.architecture.planReturn],
    ["subarchitect", process.hierarchy?.subarchitect],
  ] as const;
  for (const [step, owner] of architecture) {
    if (owner && ownsPrompt(owner, name)) {
      const contract = kernelStepOutcomeContract(step);
      return {
        prompt: owner.prompt,
        contract,
      };
    }
  }
  return undefined;
}

function architectureFlowPromptOutcome(
  process: ConfigBundle["process"],
  name: string,
): PromptOutcome | undefined {
  for (const flow of process.architecture.flows ?? []) {
    for (const step of flow.steps) {
      if (!ownsPrompt(step, name)) continue;
      return {
        prompt: step.prompt ?? name,
        contract: {
          schema: architectStepOutcomeSchema(step),
          expectation: "any",
          requireChangeSummary: false,
          extraFields: [],
        },
      };
    }
  }
  return undefined;
}

/** The owner's example prompt and expectation for a render name, if any. */
function promptOutcome(
  configs: ConfigBundle,
  name: string,
): PromptOutcome | undefined {
  if (name === FRONT_TYPE_PROMPT) {
    return {
      prompt: "front",
      contract: kernelStepOutcomeContract("front"),
    };
  }
  const { process } = configs;
  return (
    taskFlowPromptOutcome(process, name) ??
    boundaryPromptOutcome(process, name) ??
    architecturePromptOutcome(process, name) ??
    architectureFlowPromptOutcome(process, name)
  );
}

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
 * The `subagents` sample for the architect alias's harness: an acpx-bound
 * harness advertises no subagent surface, so it renders the generic launch
 * text; the native adapter carries its own named subagents, so the sample
 * renders the steering variant it can reach. A config without the alias is
 * the harness-agnostic default `none`. The samples cannot probe a binary, so
 * they never claim `spawn`.
 */
function sampledSubagents(configs: ConfigBundle): string {
  const step = configs.process.boundary.architect;
  const resolved = resolveRoleAlias(step, configs.run.aliases) ?? "pm";
  const alias = configs.run.aliases[resolved];
  if (!alias) return "none";
  return configs.run.harnesses?.[alias.harness]?.acpx ? "none" : "steer";
}

const SAMPLE_OUTCOME_FINDING =
  "- sample outcome finding from the failed attempt";

/**
 * The dry-run's task count: past the package default `sagaTaskCount`, so the
 * sample architect render exercises the reminder.
 */
const SAGA_SAMPLE_TASKS = 24;

function sampleVars(
  configs: ConfigBundle,
  target: LaunchTarget,
  library: ReturnType<typeof loadPrompts>,
  goal = path.join(resolveArtifactRoot(configs, target), "dry-run"),
): Record<string, string> {
  const roots = resolveRoots(configs, target);
  const worktree = path.join(target.configDir, "worktrees", "dry-run");
  // Samples live in prompt-var-registry.ts; a variable with a launch default
  // keeps that config-derived default instead of the registry sample.
  const samples: Record<string, string> = {};
  for (const variable of PROMPT_VARS) {
    if (!(variable.name in library.defaults))
      samples[variable.name] = variable.sample;
  }
  return {
    ...samples,
    ...pathVars(goal, worktree, roots.recordsRoot),
    setup_command: configs.repo.setup.join(" && ") || "none",
    gate_commands:
      configs.repo.gates
        .map((gate) => `- ${gate.id}: ${gate.command}`)
        .join("\n") || "none",
    reviewers: configs.process.architecture.reviewers.join(", "),
    class_types: frontClassTypesVar(configs.process.taskTypes),
    threshold: String(configs.process.sagaTaskCount ?? 20),
    depth: String(configs.process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH),
    subagents: sampledSubagents(configs),
    saga_reminder: sagaReminderVar(
      library,
      SAGA_SAMPLE_TASKS,
      configs.process.sagaTaskCount,
    ),
  };
}

/** Maps a rendered turn ask to its effective wire instruction and context map. */
function mappedAskText(
  configs: ConfigBundle,
  library: ReturnType<typeof loadPrompts>,
  bareName: string,
  rendered: string,
  promptVars: Record<string, string>,
): string {
  const values = { ...library.defaults, ...promptVars };
  const validateCmd =
    typeof values.validate_cmd === "string" && values.validate_cmd
      ? values.validate_cmd
      : undefined;
  const mapped = renderTurnMap(
    rendered,
    values,
    {
      outcomePath: promptVars.outcome_path ?? "",
      cwd: promptVars.worktree ?? "",
      step: promptStepOf(configs, bareName),
      promptName: bareName,
      ...(validateCmd ? { validateCmd } : {}),
    },
    library,
  );
  return `${mapped.instruction}\n${mapped.map}`;
}

/** Renders every configured prompt with representative turn values. */
export function dryRunPrompts(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
): PromptRender[] {
  const target = asLaunchTarget(targetOrRoot);
  const goal = path.join(resolveArtifactRoot(configs, target), "dry-run");
  const library = loadPrompts(configs.process, target, {
    aliases: configs.run.aliases,
    run: configs.run,
    runConfigPath: configs.files?.run,
    repo: configs.repo,
    goalDir: goal,
  });
  const vars = sampleVars(configs, target, library, goal);
  const repairAsks = repairPromptNames(configs);
  const mappedPrompts = mappedPromptNames(configs);
  const renderOne = (
    renderName: string,
    bareName: string,
    renderTarget: string,
  ): PromptRender => {
    const promptVars: Record<string, string> = { ...vars };
    for (const placeholder of library.placeholders(renderTarget)) {
      if (!(placeholder in promptVars) && !(placeholder in library.defaults))
        promptVars[placeholder] = `dry-run ${placeholder}`;
    }
    if (repairAsks.has(bareName)) promptVars.findings = SAMPLE_OUTCOME_FINDING;
    if (bareName === "architect-repair") {
      promptVars.role = "architect";
      promptVars.deliverable = "plan edit or stop decision";
    }
    const outcome = promptOutcome(configs, bareName);
    const contract = outcome?.contract;
    const expectation = contract?.expectation ?? "any";
    promptVars.outcome_schema = outcomeExampleVar(
      outcome?.prompt ?? bareName,
      expectation,
      contract?.schema ?? outcomeSchema,
      contract?.extraFields,
    );
    promptVars.outcome_schema_path = outcomeSchemaPathFor(
      contract?.schema ?? outcomeSchema,
      goalSchemasDir(goal),
    );
    const rendered = library.render(renderTarget, promptVars);
    return {
      name: renderName,
      text: mappedPrompts.has(bareName)
        ? mappedAskText(configs, library, bareName, rendered, promptVars)
        : rendered,
    };
  };
  return [
    ...promptNamesForConfig(configs).map((name) =>
      renderOne(name, name, DRY_RUN_RENDER_TARGETS[name] ?? name),
    ),
    ...(library.resumedNames?.() ?? []).map((name) =>
      renderOne("top/resumed/" + name, name, "top/resumed/" + name),
    ),
  ];
}

/** Writes one `<name>.md` per render under `outDir`; returns the file paths. */
export function writePromptRenders(
  renders: readonly PromptRender[],
  outDir: string,
): string[] {
  const root = path.resolve(outDir);
  const written: string[] = [];
  for (const render of renders) {
    const file = path.resolve(root, `${render.name}.md`);
    if (!file.startsWith(`${root}${path.sep}`)) {
      throw new Error(`prompt "${render.name}" would write outside ${root}`);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, render.text);
    written.push(file);
  }
  return written;
}
