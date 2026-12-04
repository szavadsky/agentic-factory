/** Renders every prompt a loaded config can run, without launching a turn. */

import fs from "node:fs";
import path from "node:path";
import { asLaunchTarget, resolveArtifactRoot, resolveRoots } from "./config.js";
import { FRONT_TYPE_PROMPT, frontClassTypesVar } from "./front-type.js";
import { outcomeExampleVar } from "./outcome-example.js";
import {
  architectStepOutcomeSchema,
  KERNEL_TURN_STEPS,
  kernelStepOutcomeContract,
  promptFlowStepOutcomeContract,
  type StepOutcomeContract,
} from "./outcome.js";
import { packPreparerOutcomeSchema } from "./pack-prep-outcome.js";
import { loadPrompts } from "./prompts.js";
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

/**
 * Every prompt the config can render: flows, boundary turns, the architecture
 * flow, the PM flow, the hierarchy consult, the process repair default, and the
 * blocks the flow renders directly.
 */
export function promptNamesForConfig(configs: ConfigBundle): string[] {
  const names = new Set<string>();
  eachPromptOwner(configs, (owner) =>
    addPrompt(names, owner.prompt, owner.repairPrompt, owner.unfinishedPrompt),
  );
  names.add(configs.process.repairPrompt ?? "delivery-repair");
  // The flow renders the rescue ask, front type ask, and runtime fragments directly, not through a step's config key.
  names.add("rescue-turn");
  names.add("architect-subarchitects");
  names.add("subarchitect-agent");
  names.add("subarchitect-host");
  names.add("bootstrap-assignment");
  names.add("digest-steer");
  names.add("gate-last-call");
  names.add("merge-conflict");
  names.add("pm-ladder");
  names.add("pm-steer-inject");
  names.add("resume");
  names.add("saga-reminder");
  names.add("standalone-upscope");
  names.add(FRONT_TYPE_PROMPT);
  return [...names].sort();
}

/** Whether this owner's first, repair or unfinished ask is the named render. */
function ownsPrompt(owner: PromptOwner, name: string): boolean {
  return [owner.prompt, owner.repairPrompt, owner.unfinishedPrompt].includes(
    name,
  );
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
        contract:
          id === "packprep"
            ? { ...contract, schema: packPreparerOutcomeSchema }
            : contract,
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
        contract:
          step === "planreturn"
            ? { ...contract, schema: outcomeSchema }
            : contract,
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

function goalVars(goal: string): Record<string, string> {
  return {
    turn: "boundary",
    iteration: "1",
    intent_path: path.join(goal, "intent.md"),
    plan_path: path.join(goal, "plan.md"),
    checkout: path.join(goal, "checkout"),
    pack_path: path.join(goal, "pack.md"),
    assessment_path: path.join(goal, "iterations", "1", "assessment.md"),
    digest_path: "",
    steers: "none",
    outcome_path: path.join(goal, "outcome.yaml"),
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
  const alias = configs.run.aliases[configs.process.boundary.architect.alias];
  if (!alias) return "none";
  return configs.run.harnesses?.[alias.harness]?.acpx ? "none" : "steer";
}

const SAMPLE_OUTCOME_FINDING =
  "- sample outcome finding from the failed attempt";

function taskVars(
  configs: ConfigBundle,
  goal: string,
  worktree: string,
): Record<string, string> {
  return {
    outcome_findings: SAMPLE_OUTCOME_FINDING,
    role: "implementer",
    deliverable: "outcome",
    findings: "1. sample finding from the previous acceptance round",
    done_allowed: "true",
    task_path: path.join(goal, "tasks", "dry-run.md"),
    front_pack: "",
    worktree,
    worktrees: "",
    resume_note: "",
    setup_command: configs.repo.setup.join(" && ") || "none",
    gate_commands:
      configs.repo.gates
        .map((gate) => `- ${gate.id}: ${gate.command}`)
        .join("\n") || "none",
    report_path: "",
    last_call: "false",
    base_hash: "0000000",
    head_hash: "1111111",
    round: "1",
    max_rounds: "3",
    prior_findings: "",
    prior_concerns: "",
    upscope_ask: "",
  };
}

function recordVars(
  configs: ConfigBundle,
  goal: string,
  recordsRoot: string,
): Record<string, string> {
  const recordsDir = path.join(recordsRoot, path.basename(goal));
  return {
    finding_count: "1",
    technical_findings: "1. sample technical finding",
    plan_notes: "none",
    reviewers: configs.process.architecture.reviewers.join(", "),
    subarchitects:
      "- epic `dry-run` — agent `subarchitect`, name `subarchitect-1`",
    launch_id: "dry-run",
    goal_dir: goal,
    records_dir: recordsDir,
    transcripts_dir: path.join(goal, "transcripts"),
    class_types: frontClassTypesVar(configs.process.taskTypes),
    tasks_dir: path.join(goal, "tasks"),
    class_path: path.join(goal, "class.yaml"),
    plans: `- goal: ${path.join(goal, "plan.md")}`,
    existing_tasks: "none",
    gate_record_path: path.join(recordsDir, "dry-run-checks"),
    repair: "",
    concerns: "none",
    holds_dir: path.join(goal, "mailbox", "holds"),
    stalls: "none",
    plan_checks: "none",
    pm_mode: "derive",
    branch: "factory-task/dry-run",
    integration_head: "1111111",
    conflicts: "none",
    epic: "dry-run-epic",
    parent_plan_path: path.join(goal, "plan.md"),
    steer: "none",
    context_data_path: path.join(goal, "status.json"),
    digest: "# Launch digest\n\nNo findings.",
    digest_rel: "iterations/1/digest.md",
    task_count: String(SAGA_SAMPLE_TASKS),
    threshold: String(configs.process.sagaTaskCount ?? 20),
    mode: "plan",
    escalated: "true",
    retry: "true",
    alias: "pm",
    model: "dry-run-model",
  };
}

/**
 * The dry-run's task count: past the package default `sagaTaskCount`, so the
 * sample architect render exercises the reminder.
 */
const SAGA_SAMPLE_TASKS = 24;

function sampleVars(
  configs: ConfigBundle,
  target: LaunchTarget,
  library: ReturnType<typeof loadPrompts>,
): Record<string, string> {
  const artifacts = resolveArtifactRoot(configs, target);
  const roots = resolveRoots(configs, target);
  const goal = path.join(artifacts, "dry-run");
  const worktree = path.join(target.configDir, "worktrees", "dry-run");
  return {
    ...goalVars(goal),
    ...taskVars(configs, goal, worktree),
    ...recordVars(configs, goal, roots.recordsRoot),
    name: "dry-run",
    reason: "relaunch",
    session_cwd: worktree,
    depth: String(configs.process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH),
    subagents: sampledSubagents(configs),
    saga_reminder: sagaReminderVar(
      library,
      SAGA_SAMPLE_TASKS,
      configs.process.sagaTaskCount,
    ),
  };
}

/** Renders every configured prompt with representative turn values. */
export function dryRunPrompts(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
): PromptRender[] {
  const target = asLaunchTarget(targetOrRoot);
  const library = loadPrompts(configs.process, target, {
    aliases: configs.run.aliases,
    run: configs.run,
    repo: configs.repo,
  });
  const vars = sampleVars(configs, target, library);
  const repairAsks = repairPromptNames(configs);
  return promptNamesForConfig(configs).map((name) => {
    const promptVars: Record<string, string> = { ...vars };
    for (const placeholder of library.placeholders(name)) {
      if (!(placeholder in promptVars) && !(placeholder in library.defaults)) {
        promptVars[placeholder] = `dry-run ${placeholder}`;
      }
    }
    if (repairAsks.has(name)) promptVars.findings = SAMPLE_OUTCOME_FINDING;
    if (name === "architect-repair") {
      promptVars.role = "architect";
      promptVars.deliverable = "plan edit or stop decision";
    }
    const outcome = promptOutcome(configs, name);
    const contract = outcome?.contract;
    const expectation = contract?.expectation ?? "any";
    promptVars.outcome_schema = outcomeExampleVar(
      outcome?.prompt ?? name,
      expectation,
      contract?.schema ?? outcomeSchema,
      contract?.extraFields,
    );
    return {
      name,
      text: library.render(name, promptVars),
    };
  });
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
