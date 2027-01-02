/** `factory validate`: file, task and outcome validation and its repairs. */

import fs from "node:fs";
import path from "node:path";
import { readText } from "../../core/records/io.js";
import {
  acceptDelivery,
  acceptQueuedTask,
} from "../../kernel/acceptance/delivery.js";
import {
  ConfigError,
  findLaunchRoot,
  hasFactoryConfig,
  loadConfigs,
  resolveGoalRepos,
  resolveLaunchTarget,
} from "../../kernel/config.js";
import {
  architectDeliveryFindings,
  epicDeliveryFindings,
} from "../../kernel/delivery-status.js";
import { derive, openRegisterTasks } from "../../kernel/derive.js";
import {
  citableDebtIds,
  flowStepOutcomeContract,
  parseOutcomeDetailed,
  processStepOutcomeContract,
  type StepOutcomeContract,
} from "../../kernel/outcome.js";
import { validateExpectation } from "../../kernel/outcome-expectation.js";
import { taskOutcomeSchema } from "../../kernel/outcome-schemas.js";
import {
  dropUnofferedDismissals,
  type OutputKind,
  outputKindForName,
} from "../../kernel/output-kind.js";
import { turnFlowStep } from "../../kernel/pending-signal.js";
import {
  PLAN_REVIEW_STEP,
  validatePlanReviewDelivery,
} from "../../kernel/plan-review.js";
import { TECH_LEAD_STEP } from "../../kernel/steps.js";
import { createFolderStore, recordsGoalDir } from "../../kernel/store.js";
import type { FlowStep, Outcome, ProcessConfig } from "../../kernel/types.js";
import { DEFAULT_HIERARCHY_DEPTH } from "../../kernel/types.js";
import type {
  StartedMeta,
  ValidateFileOptions,
  ValidateResult,
} from "./types.js";
import { crossLayerFindings } from "./validate-cross-layer.js";
import {
  fileFindings,
  inferValidateKind,
  KNOWN_VALIDATE_KINDS,
} from "./validate-files.js";
import { planCheckFindings } from "./validate-plan-check.js";
import { pmDecisionFindings } from "./validate-pm-decision.js";
import {
  outcomeRecordsDir,
  recordFacts,
  startedMeta,
} from "./validate-record.js";

/**
 * Merged process config for validation: the repo or workspace owning the file,
 * or the `--repo` fallback; an invalid config throws.
 */
function processForValidation(
  startDir: string,
  repoFallback?: string,
  processDefaultPath?: string,
): ProcessConfig {
  const root =
    findLaunchRoot(startDir) ??
    (repoFallback
      ? (findLaunchRoot(repoFallback) ?? path.resolve(repoFallback))
      : process.cwd());
  return loadConfigs(resolveLaunchTarget(root), { processDefaultPath }).process;
}

/**
 * The goal directory an outcome's record belongs to, in both the legacy
 * `<goal>/records/<record>/outcome.yaml` layout and `<recordsRoot>/<goal>/...`.
 */
async function recordGoalDir(abs: string): Promise<string | undefined> {
  const recordsDir = outcomeRecordsDir(abs);
  return recordsDir ? await recordsGoalDir(recordsDir) : undefined;
}

/**
 * The checkout root for resolving a pointer `intent.md`: prefers the goal's
 * active worktree checkout when it exists on disk so committed triage/steer
 * edits on the goal branch apply, and falls back to the launch root.
 */
function validationCheckoutRoot(
  abs: string,
  goalDir: string,
  repoFallback?: string,
): string {
  const fromFile = findLaunchRoot(path.dirname(abs));
  const fromCwd = findLaunchRoot(process.cwd());
  const fromRepo = repoFallback
    ? (findLaunchRoot(repoFallback) ?? path.resolve(repoFallback))
    : undefined;
  const root =
    (fromFile && hasFactoryConfig(fromFile) ? fromFile : undefined) ??
    fromRepo ??
    (fromCwd && hasFactoryConfig(fromCwd) ? fromCwd : undefined) ??
    fromFile ??
    fromCwd ??
    process.cwd();
  const goal = path.basename(goalDir);
  if (/^[a-z0-9][a-z0-9-]*$/.test(goal) && hasFactoryConfig(root)) {
    try {
      const target = resolveLaunchTarget(root);
      const { paths } = resolveGoalRepos(loadConfigs(target), target, goal);
      if (fs.existsSync(paths.goalCheckout)) return paths.goalCheckout;
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
    }
  }
  return root;
}

/**
 * The delivery-status findings an architect-like outcome owes: the goal file
 * for the top architect, and the epic's own file for a subarchitect whose
 * record names its epic. No record context means no file check.
 */
async function deliveryFileFindings(
  abs: string,
  process: ProcessConfig,
  started: StartedMeta | undefined,
  outcome: Outcome,
  opts: ValidateFileOptions,
): Promise<string[]> {
  const step = opts.step ?? started?.step;
  const recordsDir = outcomeRecordsDir(abs);
  const goalDir = await recordGoalDir(abs);
  if (!goalDir || !recordsDir) return [];
  const store = createFolderStore(
    goalDir,
    undefined,
    process.taskTypes ?? {},
    undefined,
    recordsDir,
  );
  const checkout = validationCheckoutRoot(abs, goalDir, opts.repo);
  const findings: string[] = [];
  if (step !== "subarchitect") {
    const depth = process.hierarchy?.depth ?? DEFAULT_HIERARCHY_DEPTH;
    const tasks = depth === 1 ? [] : await store.listTasks();
    const openTasks =
      tasks.length === 0
        ? []
        : openRegisterTasks(
            tasks,
            derive(tasks, await store.listRecords(), process.flows).tasks,
          );
    findings.push(
      ...(await architectDeliveryFindings(store, outcome, {
        checkout,
        depth,
        tasks: openTasks,
      })),
    );
    return findings;
  }
  if (!started?.architect || started.architect === "main") {
    findings.push(
      "a subarchitect outcome needs its record's started.yaml to name the epic: the epic's delivery-status.md cannot be checked without it",
    );
    return findings;
  }
  findings.push(
    ...(await epicDeliveryFindings(store, started.architect, outcome)),
  );
  return findings;
}

/**
 * Resolves the step→outcome contract for an outcome file: when the record
 * names a task slug whose task file is readable, that task's kind and flow
 * decide; otherwise process config resolves the step contract.
 */
async function resolveOutcomeContract(
  abs: string,
  started: StartedMeta | undefined,
  step: string,
  process: ProcessConfig,
): Promise<{
  contract: StepOutcomeContract;
  stepConfig?: FlowStep;
  flowSteps?: readonly FlowStep[];
}> {
  const settler = started?.step === step && started.signalKind !== undefined;
  const recordsDir = outcomeRecordsDir(abs);
  const goalDir = recordsDir ? await recordsGoalDir(recordsDir) : undefined;
  if (started?.slug && goalDir) {
    const store = createFolderStore(
      goalDir,
      undefined,
      process.taskTypes ?? {},
      undefined,
      recordsDir,
    );
    const taskFile = store.tasks.path(started.slug);
    if (fs.existsSync(taskFile)) {
      const task = await store.readTask(started.slug);
      const flow = task ? process.flows[task.flow] : undefined;
      const stepConfig = flow && turnFlowStep(flow, step, settler);
      if (task && stepConfig) {
        return {
          contract: flowStepOutcomeContract(
            stepConfig,
            task.kind,
            taskOutcomeSchema(task, process.taskTypes),
            settler ? "settler" : undefined,
          ),
          stepConfig,
          flowSteps: process.flows[task.flow]?.steps,
        };
      }
    }
  }
  const resolved = processStepOutcomeContract(step, process, settler);
  return {
    contract: resolved,
    stepConfig: resolved.step,
    flowSteps: resolved.flowSteps,
  };
}

function outputKindOfContract(
  contract: StepOutcomeContract,
): OutputKind | undefined {
  return contract.output !== undefined
    ? outputKindForName(contract.output, contract.schema)
    : undefined;
}

function contractDeliveryFindings(
  outcome: Outcome,
  contract: StepOutcomeContract,
  output: OutputKind | undefined,
  started: StartedMeta | undefined,
  lastCall: boolean,
  knownDebts: ReadonlySet<string> | undefined,
): string[] {
  if (output !== undefined) {
    return output.check(outcome, {
      lastCall,
      ...(contract.taskKind !== undefined
        ? { taskKind: contract.taskKind }
        : {}),
      ...(knownDebts !== undefined ? { knownDebts } : {}),
    });
  }
  return validateExpectation(outcome, contract.expectation ?? "any", {
    ...(started ? { taskStep: Boolean(started.slug) } : {}),
    ...(knownDebts !== undefined ? { knownDebts } : {}),
  });
}

/**
 * One outcome's findings. A launch folder's `--acceptance` facts judge it as
 * the kernel's post-turn read will, without reading kernel records. Without
 * them `--step` wins and the record's `started.yaml` supplies the step
 * otherwise, adding that step's expectation and record-context checks; with
 * neither, only the schema is enforced.
 */
async function outcomeResult(
  abs: string,
  text: string,
  opts: ValidateFileOptions,
): Promise<ValidateResult> {
  const located = (lines: readonly string[]) =>
    lines.map((line) => `${abs}: ${line}`);
  try {
    if (opts.acceptance) {
      const verdict = await acceptDelivery(path.resolve(opts.acceptance), text);
      return {
        findings: located(verdict.findings),
        advisories: located(verdict.advisories),
      };
    }
    const process = () =>
      processForValidation(
        path.dirname(abs),
        opts.repo,
        opts.processDefaultPath,
      );
    const started = startedMeta(abs);
    const step = opts.step ?? started?.step;
    if (!step) {
      const { advisories } = parseOutcomeDetailed(text);
      return {
        findings: [],
        stepIndependent: true,
        ...(advisories.length > 0 ? { advisories: located(advisories) } : {}),
      };
    }
    const proc = process();
    const { contract, stepConfig, flowSteps } = await resolveOutcomeContract(
      abs,
      started,
      step,
      proc,
    );
    const { outcome, advisories: droppedAdvisories } = parseOutcomeDetailed(
      text,
      contract.schema,
    );
    const output = outputKindOfContract(contract);
    const advisories = [
      ...droppedAdvisories,
      ...dropUnofferedDismissals(outcome, output?.offersDismiss ?? false),
    ];
    const { recordId, records, lastCall } = await recordFacts(
      abs,
      started,
      step,
      stepConfig,
      flowSteps,
      Boolean(outcome.debtClosed?.length),
      proc,
    );
    const knownDebts = records ? citableDebtIds(records, recordId) : undefined;
    const delivery = contractDeliveryFindings(
      outcome,
      contract,
      output,
      started,
      lastCall,
      knownDebts,
    );
    if (contract.expectation === "architect") {
      delivery.push(
        ...(await deliveryFileFindings(abs, proc, started, outcome, opts)),
      );
    }
    if (step === PLAN_REVIEW_STEP) {
      delivery.push(...validatePlanReviewDelivery(outcome));
    }
    if (step === TECH_LEAD_STEP) {
      delivery.push(...(await planCheckFindings(abs, outcome, proc)));
    }
    delivery.push(
      ...(await pmDecisionFindings(abs, outcome, proc, {
        iteration: started?.iteration,
        seq: started?.seq,
        runConfig: opts.runConfig,
        repo: opts.repo,
      })),
    );
    return { findings: located(delivery), advisories: located(advisories) };
  } catch (err) {
    return { findings: located([(err as Error).message]) };
  }
}

/**
 * Validates one schema-enforced file with the same validators as the
 * schema-validation gate. Findings, empty when valid; unknown kinds and
 * missing files throw.
 */
export async function validateFile(
  file: string,
  opts: ValidateFileOptions = {},
): Promise<ValidateResult> {
  const abs = path.resolve(file);
  const runConfig = opts.runConfig ? path.resolve(opts.runConfig) : undefined;
  const policy = opts.policy ? path.resolve(opts.policy) : undefined;
  const stat = await fs.promises.stat(abs).catch(() => null);
  if (!stat) throw new Error(`no such file: ${file}`);
  if (!stat.isFile()) throw new Error(`not a file: ${file}`);
  // A step may declare an outcome path no naming rule knows.
  const kind =
    runConfig === abs
      ? "run"
      : policy === abs
        ? "policy"
        : (inferValidateKind(abs) ?? (opts.acceptance ? "outcome" : null));
  if (!kind) {
    throw new Error(
      `unknown file kind: ${file} (expected ${KNOWN_VALIDATE_KINDS}; use --run-config for run files or --policy for rotation policy files)`,
    );
  }
  const text = await readText(abs);
  if (kind === "outcome") return await outcomeResult(abs, text, opts);
  if (kind === "task" && opts.acceptance) {
    const queued = await acceptQueuedTask(path.resolve(opts.acceptance), abs);
    if (queued) return { findings: queued };
  }
  const findings = await fileFindings({
    file: abs,
    text,
    kind,
    repo: opts.repo,
    process: () =>
      processForValidation(
        path.dirname(abs),
        opts.repo,
        opts.processDefaultPath,
      ),
    flows: true,
  });
  const crossLayer = await crossLayerFindings(abs, kind, {
    ...opts,
    runConfig,
  });
  findings.push(...crossLayer.findings);
  return { findings, warnings: crossLayer.warnings };
}
