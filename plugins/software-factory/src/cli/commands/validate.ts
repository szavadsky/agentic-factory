/** `factory validate`: file, task and outcome validation and its repairs. */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { readText } from "../../core/records/io.js";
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
  flowStepOutcomeContract,
  parseOutcome,
  processStepOutcomeContract,
  type StepOutcomeContract,
  validateExpectation,
} from "../../kernel/outcome.js";
import { taskOutcomeSchema } from "../../kernel/outcome-schemas.js";
import { PLAN_CHECK_STEP } from "../../kernel/plan-check.js";
import {
  PLAN_REVIEW_STEP,
  validatePlanReviewDelivery,
} from "../../kernel/plan-review.js";
import {
  isAcceptanceStep,
  isLastReviewCall,
  isValidateReviewStep,
  launchesBefore,
} from "../../kernel/review.js";
import {
  createFolderStore,
  outcomeRecordDir,
  recordsGoalDir,
} from "../../kernel/store.js";
import type { FlowStep, Outcome, ProcessConfig } from "../../kernel/types.js";
import { DEFAULT_HIERARCHY_DEPTH } from "../../kernel/types.js";
import type { ValidateFileOptions, ValidateResult } from "./types.js";
import { crossLayerFindings } from "./validate-cross-layer.js";
import {
  KNOWN_VALIDATE_KINDS,
  fileFindings,
  inferValidateKind,
} from "./validate-files.js";
import { planCheckFindings } from "./validate-plan-check.js";
import { pmDecisionFindings } from "./validate-pm-decision.js";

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
 * The step, sequence, architect, slug, revision and iteration a record
 * directory's `started.yaml` gives its outcome. Absent when the file is not in
 * a record directory; a broken record is an error, never a silently weaker
 * check.
 */
function startedMeta(absPath: string):
  | {
      step: string;
      seq: number;
      architect?: string;
      slug?: string;
      revision?: number;
      iteration?: number;
      standaloneUpscope?: boolean;
    }
  | undefined {
  const recordDir = outcomeRecordDir(absPath);
  if (!recordDir) return undefined;
  const started = path.join(recordDir, "started.yaml");
  let parsed: unknown;
  try {
    parsed = yaml.parse(fs.readFileSync(started, "utf8"));
  } catch (err) {
    throw new Error(`${started}: not valid YAML: ${(err as Error).message}`);
  }
  const meta = parsed as {
    step?: unknown;
    seq?: unknown;
    architect?: unknown;
    slug?: unknown;
    revision?: unknown;
    iteration?: unknown;
    standaloneUpscope?: unknown;
  } | null;
  if (typeof meta?.step !== "string" || !meta.step) {
    throw new Error(`${started}: no step to infer the outcome's contract from`);
  }
  if (typeof meta.seq !== "number" || !Number.isInteger(meta.seq)) {
    throw new Error(
      `${started}: no sequence to separate earlier launches from this one`,
    );
  }
  const revision = meta.revision;
  if (
    revision !== undefined &&
    (typeof revision !== "number" ||
      !Number.isInteger(revision) ||
      revision < 0)
  ) {
    throw new Error(`${started}: revision must be a non-negative integer`);
  }
  const iteration = meta.iteration;
  if (
    iteration !== undefined &&
    (typeof iteration !== "number" ||
      !Number.isInteger(iteration) ||
      iteration < 0)
  ) {
    throw new Error(`${started}: iteration must be a non-negative integer`);
  }
  return {
    step: meta.step,
    seq: meta.seq,
    ...(typeof meta.architect === "string" && meta.architect
      ? { architect: meta.architect }
      : {}),
    ...(typeof meta.slug === "string" && meta.slug ? { slug: meta.slug } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(iteration !== undefined ? { iteration } : {}),
    ...(typeof meta.standaloneUpscope === "boolean"
      ? { standaloneUpscope: meta.standaloneUpscope }
      : {}),
  };
}

/**
 * The records directory an outcome's record lives in: the parent of the
 * record directory, when `started.yaml` sits beside the outcome. Undefined
 * for an outcome outside a record.
 */
function outcomeRecordsDir(abs: string): string | undefined {
  const recordDir = outcomeRecordDir(abs);
  return recordDir ? path.dirname(recordDir) : undefined;
}

/**
 * The record facts an outcome is judged with: the record beside it, and the
 * acceptance call's own step launch count. Reads the records tree once so
 * `debtClosed` ids and the step's earlier launches share it, in both the
 * repo's `records` layout and a goal's {@link recordsGoalDir} layout.
 */
async function recordFacts(
  abs: string,
  started: ReturnType<typeof startedMeta>,
  step: string,
  stepConfig: FlowStep | undefined,
  flowSteps: readonly FlowStep[] | undefined,
  hasDebt: boolean,
  process: ProcessConfig,
) {
  const recordsDir = outcomeRecordsDir(abs);
  const recordId = path.basename(outcomeRecordDir(abs) ?? path.dirname(abs));
  const acceptance =
    started?.step === step &&
    stepConfig !== undefined &&
    isAcceptanceStep(stepConfig);
  const goalDir = recordsDir ? await recordsGoalDir(recordsDir) : undefined;
  const records =
    recordsDir !== undefined && (hasDebt || acceptance)
      ? await createFolderStore(
          goalDir ?? path.dirname(recordsDir),
          undefined,
          process.taskTypes ?? {},
          undefined,
          recordsDir,
        ).listRecords()
      : undefined;
  // A validate review's `changes` goes to its adjudicator, not the author:
  // like the reducer, it is exempt from the last-call count.
  const validateReview =
    stepConfig !== undefined &&
    flowSteps !== undefined &&
    isValidateReviewStep(flowSteps, step);
  const lastCall =
    acceptance &&
    started !== undefined &&
    stepConfig !== undefined &&
    !validateReview
      ? isLastReviewCall(
          stepConfig,
          launchesBefore(records ?? [], started).changeRequests,
        )
      : false;
  return { recordId, records, lastCall };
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
  started: ReturnType<typeof startedMeta>,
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
  started: ReturnType<typeof startedMeta>,
  step: string,
  process: ProcessConfig,
): Promise<{
  contract: StepOutcomeContract;
  stepConfig?: FlowStep;
  flowSteps?: readonly FlowStep[];
}> {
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
      const stepConfig = task
        ? process.flows[task.flow]?.steps.find((s) => s.id === step)
        : undefined;
      if (task && stepConfig) {
        return {
          contract: flowStepOutcomeContract(
            stepConfig,
            task.kind,
            taskOutcomeSchema(task, process.taskTypes),
          ),
          stepConfig,
          flowSteps: process.flows[task.flow]?.steps,
        };
      }
    }
  }
  const resolved = processStepOutcomeContract(step, process);
  return {
    contract: resolved,
    stepConfig: resolved.step,
    flowSteps: resolved.flowSteps,
  };
}

/**
 * One outcome's findings for the step it was given for: `--step` wins, the
 * record's `started.yaml` supplies it otherwise. Without either, only the
 * schema is enforced and the caller reports the narrower check.
 */
async function outcomeResult(
  abs: string,
  text: string,
  opts: ValidateFileOptions,
): Promise<ValidateResult> {
  try {
    const findings = await fileFindings({
      file: abs,
      text,
      kind: "outcome",
      process: () =>
        processForValidation(
          path.dirname(abs),
          opts.repo,
          opts.processDefaultPath,
        ),
      flows: false,
    });
    if (findings.length > 0) return { findings };
    const started = startedMeta(abs);
    const step = opts.step ?? started?.step;
    if (!step) return { findings, stepIndependent: true };
    const process = processForValidation(
      path.dirname(abs),
      opts.repo,
      opts.processDefaultPath,
    );
    const resolved = await resolveOutcomeContract(abs, started, step, process);
    const { contract, stepConfig, flowSteps } = resolved;
    const outcome = parseOutcome(text, contract.schema);
    const expectation = contract.expectation;
    const { recordId, records, lastCall } = await recordFacts(
      abs,
      started,
      step,
      stepConfig,
      flowSteps,
      Boolean(outcome.debtClosed?.length),
      process,
    );
    const delivery = validateExpectation(outcome, expectation, {
      lastCall,
      // The turn's own record says what it asked; `--step` naming another step voids it.
      ...(started?.step === step && started.standaloneUpscope !== undefined
        ? { standaloneUpscope: started.standaloneUpscope }
        : {}),
      ...(contract.requireChangeSummary ? { requireChangeSummary: true } : {}),
      ...(contract.requireFindingsForChanges
        ? { requireFindingsForChanges: true }
        : {}),
      ...(records ? { records, excludeRecordId: recordId } : {}),
    });
    if (expectation === "architect") {
      delivery.push(
        ...(await deliveryFileFindings(abs, process, started, outcome, opts)),
      );
    }
    if (step === PLAN_REVIEW_STEP) {
      delivery.push(...validatePlanReviewDelivery(outcome));
    }
    if (step === PLAN_CHECK_STEP) {
      delivery.push(...(await planCheckFindings(abs, outcome, process)));
    }
    delivery.push(
      ...(await pmDecisionFindings(abs, outcome, process, {
        iteration: started?.iteration,
        seq: started?.seq,
        runConfig: opts.runConfig,
      })),
    );
    return { findings: delivery.map((finding) => `${abs}: ${finding}`) };
  } catch (err) {
    return { findings: [`${abs}: ${(err as Error).message}`] };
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
  const kind =
    runConfig === abs
      ? "run"
      : policy === abs
        ? "policy"
        : inferValidateKind(abs);
  if (!kind) {
    throw new Error(
      `unknown file kind: ${file} (expected ${KNOWN_VALIDATE_KINDS}; use --run-config for run files or --policy for rotation policy files)`,
    );
  }
  const text = await readText(abs);
  if (kind === "outcome") return await outcomeResult(abs, text, opts);
  const findings = await fileFindings({
    file: abs,
    text,
    kind,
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
