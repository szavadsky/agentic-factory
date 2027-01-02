/** Renders every prompt a loaded config can run, without launching a turn. */

import fs from "node:fs";
import path from "node:path";
import { renderPreparedAsk } from "./agent/launch-folder-ask.js";
import { recordsRootRedactor } from "./agent/launch-folder-records.js";
import { asLaunchTarget, resolveArtifactRoot, resolveRoots } from "./config.js";
import { FRONT_TYPE_PROMPT } from "./prompt-flow-names.js";
import {
  architectStepOutcomeSchema,
  architectureTurnOutcomeSchema,
  KERNEL_TURN_STEPS,
  kernelStepOutcomeContract,
  promptFlowStepOutcomeContract,
  type StepOutcomeContract,
} from "./outcome.js";
import { allFlowSteps } from "./flow-steps.js";
import { outcomeExampleVar } from "./outcome-example.js";
import { goalSchemasDir, outcomeSchemaPathFor } from "./outcome-schemas.js";
import { outputKindForName } from "./output-kind.js";
import { promptModel } from "./prompt-contract-graph.js";
import {
  dryRunInventoryLines,
  dryRunRenderEntries,
} from "./prompt-dry-run-inventory.js";
import {
  KERNEL_PROMPT_STEPS,
  KERNEL_TURN_PROMPTS,
} from "./prompt-dry-run-names.js";
import { sampleVars } from "./prompt-dry-run-samples.js";
import { addPrompt } from "./prompt-flow-names.js";
import type { PromptRender } from "./prompt-types.js";
import { promptLayersFor, promptLibraryForLayers } from "./prompts.js";
import type { PromptLibrary } from "./prompts-types.js";
import type { ConfigBundle, LaunchTarget } from "./types.js";
import { outcomeSchema } from "./types.js";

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
    for (const step of allFlowSteps(flow)) visit(step);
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

/** Bare prompt names whose runtime asks rendered through a launch folder. */
function mappedPromptNames(configs: ConfigBundle): Set<string> {
  const names = new Set<string>(KERNEL_TURN_PROMPTS);
  addConfiguredPrompts(names, configs);
  return names;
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
      allFlowSteps(flow).map(
        (step) => [step.id, step] as [string, PromptOwner],
      ),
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
    if (
      (ownsPrompt(turn, name) || KERNEL_PROMPT_STEPS[name] === id) &&
      Object.hasOwn(KERNEL_TURN_STEPS, id)
    ) {
      const contract =
        id === "architect"
          ? {
              schema: architectureTurnOutcomeSchema(process, "architect"),
              expectation: KERNEL_TURN_STEPS.architect,
              extraFields: [],
            }
          : kernelStepOutcomeContract(id as keyof typeof KERNEL_TURN_STEPS);
      return {
        prompt: ownsPrompt(turn, name) ? turn.prompt : name,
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
      return {
        prompt: owner.prompt,
        contract: {
          schema: architectureTurnOutcomeSchema(process, step),
          expectation: KERNEL_TURN_STEPS[step],
          extraFields: [],
        },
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

const SAMPLE_OUTCOME_FINDING =
  "- sample outcome finding from the failed attempt";

/** Renders a turn ask as its launch-folder instruction plus prepared file bodies. */
function mappedAskText(
  configs: ConfigBundle,
  library: PromptLibrary,
  redactRecords: (text: string) => string,
  bareName: string,
  rendered: string,
  promptVars: Record<string, unknown>,
  variables: readonly string[],
): string {
  const values = { ...library.defaults, ...promptVars };
  const validateCmd =
    typeof values.validate_cmd === "string" && values.validate_cmd
      ? values.validate_cmd
      : "";
  const goalDir =
    typeof promptVars.goal_dir === "string" ? promptVars.goal_dir : ".";
  const folderPath =
    typeof promptVars.launch_folder === "string" && promptVars.launch_folder
      ? promptVars.launch_folder
      : path.join(goalDir, ".folders", bareName, "dry-run");
  const outcomePath =
    typeof promptVars.outcome_path === "string" ? promptVars.outcome_path : "";
  const step = promptStepOf(configs, bareName);
  const granted = configs.process.recordsGrant?.includes(step) ?? false;
  const redact = granted ? undefined : redactRecords;
  const prepared = renderPreparedAsk(rendered, values, {
    folderPath,
    manifestPath: path.join(folderPath, "manifest.yaml"),
    step,
    outcomePath,
    validationCommand: validateCmd,
    library,
    variables,
    ...(redact ? { redact } : {}),
  });
  const bodies = Object.entries(prepared.files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, content]) => {
      const label = path.basename(name, ".md");
      return `\n## ${label}\n\n${content}`;
    })
    .join("");
  return `${prepared.instruction}${bodies}`;
}

/** Resolves the dry-run target, goal, prompt layers and library in one stack. */
function dryRunStack(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
) {
  const target = asLaunchTarget(targetOrRoot);
  const goal = path.join(resolveArtifactRoot(configs, target), "dry-run");
  const layers = promptLayersFor(configs.process, target, {
    run: configs.run,
    repo: configs.repo,
    ...(configs.files?.run !== undefined
      ? { runConfigPath: configs.files.run }
      : {}),
    files: configs.files,
  });
  const library = promptLibraryForLayers(layers, configs.process, {
    aliases: configs.run.aliases,
    run: configs.run,
    runConfigPath: configs.files?.run,
    repo: configs.repo,
    goalDir: goal,
    files: configs.files,
  });
  return { target, goal, layers, library };
}

/** The render names the dry run emits, from the single inventory definition. */
export function dryRunRenderNames(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
  all = true,
): string[] {
  const { layers, library } = dryRunStack(configs, targetOrRoot);
  const model = promptModel({ layers, library });
  const configured = new Set<string>();
  addConfiguredPrompts(configured, configs);
  return dryRunRenderEntries(model, configured, all).map(
    (entry) => entry.renderName,
  );
}

/** Builds the prompt library and layers and renders every entry, without the contract inventory. */
function dryRunCore(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
  values: Readonly<Record<string, unknown>> = {},
  all: boolean = false,
) {
  const { target, goal, layers, library } = dryRunStack(configs, targetOrRoot);
  const model = promptModel({ layers, library });
  const vars = sampleVars(configs, target, library, goal);
  const repairAsks = repairPromptNames(configs);
  const mappedPrompts = mappedPromptNames(configs);
  const configured = new Set<string>();
  addConfiguredPrompts(configured, configs);
  const roots = resolveRoots(configs, target);
  const redactRecords = recordsRootRedactor(roots.recordsRoot);
  const renderOne = (entry: {
    renderName: string;
    bareName: string;
    renderTarget: string;
  }): PromptRender => {
    const { renderName, bareName, renderTarget } = entry;
    const promptVars: Record<string, unknown> = { ...vars };
    for (const placeholder of library.placeholders(renderTarget)) {
      if (
        !(placeholder in promptVars) &&
        !(placeholder in library.defaults) &&
        !(placeholder in values)
      )
        promptVars[placeholder] = `dry-run ${placeholder}`;
    }
    if (repairAsks.has(bareName)) {
      promptVars.findings = SAMPLE_OUTCOME_FINDING;
      promptVars.repair_findings = SAMPLE_OUTCOME_FINDING;
    }
    if (bareName === "architect-repair") {
      promptVars.role = "architect";
      promptVars.deliverable = "plan edit or stop decision";
    }
    const outcome = promptOutcome(configs, bareName);
    const contract = outcome?.contract;
    const output =
      contract?.output !== undefined
        ? outputKindForName(contract.output, contract.schema)
        : (contract?.expectation ?? "any");
    promptVars.outcome_schema = outcomeExampleVar(
      outcome?.prompt ?? bareName,
      output,
      contract?.schema ?? outcomeSchema,
      contract?.extraFields,
    );
    promptVars.outcome_schema_path = outcomeSchemaPathFor(
      contract?.schema ?? outcomeSchema,
      goalSchemasDir(goal),
    );
    Object.assign(promptVars, values);
    const rendered = library.render(renderTarget, promptVars);
    return {
      name: renderName,
      text: mappedPrompts.has(bareName)
        ? mappedAskText(
            configs,
            library,
            redactRecords,
            bareName,
            rendered,
            promptVars,
            library.placeholders(renderTarget, promptVars),
          )
        : rendered,
    };
  };
  const renders = dryRunRenderEntries(model, configured, all).map(renderOne);
  return { renders, library, layers, vars, model };
}

/** Renders every variant and message plus the top/include contract inventory. */
export function dryRunPromptsReport(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
  values: Readonly<Record<string, unknown>> = {},
): { renders: PromptRender[]; inventory: string[] } {
  const { renders, library, layers, vars, model } = dryRunCore(
    configs,
    targetOrRoot,
    values,
    true,
  );
  const inventory = dryRunInventoryLines(model, library, layers, vars, values);
  return { renders, inventory };
}

/** Renders every prompt for the loaded config with representative turn values. */
export function dryRunPrompts(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
  values?: Readonly<Record<string, unknown>>,
): PromptRender[] {
  return dryRunCore(configs, targetOrRoot, values, false).renders;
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
