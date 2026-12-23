/**
 * The goal-start step sequence declared in process config: the branch, the
 * front classifier, then extra prompt steps in list order. Built-in ids bind
 * to kernel execution; a custom id runs one agent turn under the goal
 * checkout's integration lock. A bigger goal's code map is the scout's, not a
 * `git ls-files` dump in every pack.
 */
import fs from "node:fs";
import path from "node:path";
import { git } from "../core/git/exec.js";
import { runAgentTurn } from "./agent.js";
import { codeMapRoots, isTestPath, shallowCodeMap } from "./context-pack.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import type { CodeScope } from "./context-pack/types.js";
import { FrontClassError, readFrontClass } from "./flow-context.js";
import { resolveTurn } from "./flow-context-targets.js";
import { resolveRoleAlias } from "./role-alias.js";
import type { TurnTarget } from "./flow-types.js";
import {
  gateCommandsText,
  gateTiersText,
  INFRA_FILE,
  InfraError,
  infraPath,
  missingGateCause,
  readInfra,
  readInfraRaw,
} from "./infra.js";
import { runBoundaryTurn } from "./integration-lock.js";
import { hasStopFile } from "./launch-bounds.js";
import { generalOutcomeSchema } from "./outcome-schemas.js";
import { scriptMeta } from "./record.js";
import type {
  IngestionStepConfig,
  IngestionWhenClass,
  KernelRuntime,
  Outcome,
  StepRecord,
} from "./types.js";
import type { IngestionResult } from "./ingestion-types.js";
export type { IngestionResult } from "./ingestion-types.js";

export const CODE_MAP_FILE = "code-map.md";

/** The goal-relative code-map artifact the scout step writes and packs read. */
function codeMapFile(runtime: KernelRuntime): string {
  return runtime.store.pathOf({ area: "goal", rel: CODE_MAP_FILE });
}

/** The steps process config declares; absent reads as the kernel default. */
function ingestionSteps(runtime: KernelRuntime): IngestionStepConfig[] {
  return (
    runtime.configs.process.ingestion ?? [{ id: "branch" }, { id: "front" }]
  );
}

/**
 * The configured ingestion step ids. These steps have no mechanical settle
 * after the turn — their product is the files the agent wrote — so recovery can
 * adopt a delivered outcome for one where a task turn must be redispatched.
 */
export function ingestionStepIds(runtime: KernelRuntime): ReadonlySet<string> {
  return new Set(ingestionSteps(runtime).map((step) => step.id));
}

/**
 * Whether a delivered outcome completes a step: the turn said done and the
 * artifact the step promised is on disk. A scout that died between its outcome
 * and its code map is unfinished, so its step reruns and the loud
 * missing-deliverable failure still fires.
 */
function deliveredComplete(
  step: IngestionStepConfig,
  runtime: KernelRuntime,
  outcome: Outcome | undefined,
): boolean {
  return (
    outcome?.status === "done" &&
    missingDeliverable(step, runtime) === undefined
  );
}

/**
 * Whether a killed turn's delivered outcome completes its configured ingestion
 * step. Recovery adopts a step only through this predicate: a done outcome the
 * step never backed with its artifact is not a result, and a blocked or failed
 * outcome is the turn's own stop, never a completion.
 */
export function deliveredIngestionComplete(
  runtime: KernelRuntime,
  stepId: string,
  outcome: Outcome | undefined,
): boolean {
  if (outcome?.status !== "done") return false;
  if (stepId === "front") {
    try {
      return readFrontClass(runtime) !== null;
    } catch (err) {
      // A malformed class is the front step's failure to report, not adoption.
      if (err instanceof FrontClassError) return false;
      throw err;
    }
  }
  const step = ingestionSteps(runtime).find((entry) => entry.id === stepId);
  return step !== undefined && deliveredComplete(step, runtime, outcome);
}

function isStepFinished(
  step: IngestionStepConfig,
  records: StepRecord[],
  runtime: KernelRuntime,
): boolean {
  if (step.id === "branch") {
    return records.some(
      (r) =>
        r.step === "branch" &&
        r.endedAt &&
        (r.outcome?.status === "done" || r.ok === true),
    );
  }
  if (step.id === "front") {
    try {
      if (readFrontClass(runtime) === null) return false;
    } catch (err) {
      if (err instanceof FrontClassError) throw err;
      return false;
    }
    return records.some(
      (r) => r.step === "front" && r.endedAt && r.outcome?.status === "done",
    );
  }
  return records.some(
    (r) =>
      r.step === step.id &&
      r.endedAt &&
      deliveredComplete(step, runtime, r.outcome),
  );
}

function shouldSkipStep(
  step: IngestionStepConfig,
  goalClass: IngestionWhenClass | undefined,
): boolean {
  return (
    goalClass !== undefined &&
    step.when !== undefined &&
    !step.when.includes(goalClass)
  );
}

/** The goal-branch step records the integration checkout it stands on: the
 * launch created the checkout before this; the step observes it. */
async function runBranchStep(
  runtime: KernelRuntime,
  iteration: number,
): Promise<void> {
  let on: string;
  try {
    const current = await git(
      runtime.paths.goalCheckout,
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { allowFail: true },
    );
    on =
      current.code === 0 && current.stdout.trim()
        ? current.stdout.trim()
        : "(detached HEAD)";
  } catch {
    on = "(unreadable)";
  }
  const ok = on === runtime.paths.integrationBranch;
  await runtime.store.appendRecord(scriptMeta(iteration, "branch"), {
    ok,
    outcome: {
      status: ok ? "done" : "failed",
      summary: `integration checkout on ${on}; goal branch ${runtime.paths.integrationBranch}`,
      concerns: [],
      forward: [],
    },
  });
}

/** The template variables one ingestion agent step reads. */
function ingestionStepVars(
  runtime: KernelRuntime,
  iteration: number,
  packPath: string,
  extra: { codeMapPath: string; infraPath: string },
): Record<string, string> {
  return {
    iteration: String(iteration),
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    plan_path: runtime.store.plans.path,
    tasks_dir: runtime.store.tasks.dir,
    class_path: runtime.store.pathOf({ area: "goal", rel: "class.yaml" }),
    pack_path: packPath,
    checkout: runtime.paths.goalCheckout,
    setup_command: runtime.configs.repo.setup.join(" && ") || "none",
    gate_commands: gateCommandsText(
      runtime.store.goalDir,
      runtime.configs.repo.gates,
    ),
    code_map_path: extra.codeMapPath,
    infra_path: extra.infraPath,
    current_infra: readInfraRaw(runtime.store.goalDir),
    incident_evidence: "none",
    gate_tiers: gateTiersText(),
  };
}

async function runGenericIngestionStep(
  runtime: KernelRuntime,
  iteration: number,
  step: IngestionStepConfig,
): Promise<IngestionResult> {
  reloadConfigsIfChanged(runtime);
  const fresh =
    ingestionSteps(runtime).find((entry) => entry.id === step.id) ?? step;
  const packPath = await runtime.store.localPath({
    area: "iterations",
    rel: `${iteration}/context-pack.md`,
  });
  const alias = resolveRoleAlias(fresh, runtime.configs.run.aliases) ?? "pm";
  const codeMapPath = codeMapFile(runtime);
  const target: TurnTarget = {
    ...resolveTurn(runtime, fresh.prompt!, alias, undefined),
    ...(fresh.deliverable ? { deliverable: fresh.deliverable } : {}),
  };
  const result = await runBoundaryTurn(
    runtime,
    { iteration, step: fresh.id },
    () =>
      runAgentTurn(runtime, {
        target,
        cwd: runtime.paths.goalCheckout,
        meta: { iteration, step: fresh.id, round: 1 },
        vars: ingestionStepVars(runtime, iteration, packPath, {
          codeMapPath,
          infraPath: infraPath(runtime.store.goalDir),
        }),
        expectation: "any",
        outcomeSchema: generalOutcomeSchema,
      }),
  );
  if (!result.outcome) {
    const stop = result.record.stop;
    const detail =
      stop && "cause" in stop ? `: ${(stop as { cause: string }).cause}` : "";
    return {
      cause: `ingestion step "${fresh.id}" produced no outcome (${stop?.kind ?? "no stop"}${detail})`,
      step: fresh.id,
      ...(stop?.kind === "infra"
        ? { stopCause: stop.cause, stopDetails: stop.details }
        : {}),
    };
  }
  if (result.outcome.status !== "done") {
    return {
      cause: `ingestion step "${fresh.id}" ended ${result.outcome.status}: ${result.outcome.summary}`,
      step: fresh.id,
      blocked: result.outcome.status === "blocked",
    };
  }
  return {};
}

/** One step's promised artifact is missing or invalid; none when present. */
function missingDeliverable(
  step: IngestionStepConfig,
  runtime: KernelRuntime,
): string | undefined {
  if (step.id === "scout") {
    const file = codeMapFile(runtime);
    if (fs.existsSync(file)) return undefined;
    return `ingestion step "scout" wrote no code map at ${file}`;
  }
  if (step.id !== "infra") return undefined;
  const file = infraPath(runtime.store.goalDir);
  try {
    if (readInfra(runtime.store.goalDir) !== undefined) return undefined;
  } catch (err) {
    if (err instanceof InfraError) {
      return `ingestion step "infra" wrote an invalid ${INFRA_FILE}: ${err.message}`;
    }
    throw err;
  }
  return `ingestion step "infra" wrote no ${INFRA_FILE} at ${file}`;
}

/** The scout-written entries, one per line; empty when no scout wrote one. */
function parseCodeMap(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/^-\s+/, "").trim())
    .filter(Boolean);
}

/** The scout's entries from the artifact, or an empty list when it is absent. */
function readScoutedCodeMap(
  runtime: KernelRuntime,
  records: StepRecord[],
): string[] {
  const wantsMap = ingestionSteps(runtime).some((s) => s.id === "scout");
  if (!wantsMap) return [];
  const file = codeMapFile(runtime);
  if (!fs.existsSync(file)) return [];
  const scouted = records.some(
    (r) => r.step === "scout" && r.endedAt && r.outcome?.status === "done",
  );
  if (!scouted) return [];
  return parseCodeMap(fs.readFileSync(file, "utf8"));
}

/**
 * The code map the packs carry: the scout's when a scout step is in the
 * sequence and has written one, else the shallow index of the checkout. A
 * non-bigger goal reads the scout's line only when a scout turn ran for it.
 */
export async function contextCodeMap(
  runtime: KernelRuntime,
  list?: () => Promise<string[] | undefined>,
): Promise<string[]> {
  const scouted = readScoutedCodeMap(
    runtime,
    await runtime.store.listRecords(),
  );
  if (scouted.length > 0) return scouted;
  const files = await (list ?? (() => checkoutFiles(runtime)))();
  if (files === undefined) return [];
  return shallowCodeMap(files);
}

/** The checkout's tracked files, or undefined when it cannot be listed. */
async function checkoutFiles(
  runtime: KernelRuntime,
): Promise<string[] | undefined> {
  try {
    const listed = await git(runtime.paths.goalCheckout, ["ls-files"], {
      allowFail: true,
    });
    if (listed.code !== 0) return undefined;
    return listed.stdout.split("\n").filter(Boolean);
  } catch {
    return undefined;
  }
}

/**
 * Source and test files and lines of the goal checkout under the code map's
 * roots; absent when the map names no root or the checkout cannot be listed.
 */
async function contextScope(
  runtime: KernelRuntime,
  codeMap: readonly string[],
  list: () => Promise<string[] | undefined>,
): Promise<CodeScope | undefined> {
  const roots = codeMapRoots(codeMap);
  if (roots.length === 0) return undefined;
  const files = await list();
  if (files === undefined) return undefined;
  const scope: CodeScope = {
    roots,
    sourceFiles: 0,
    sourceLines: 0,
    testFiles: 0,
    testLines: 0,
  };
  for (const file of files) {
    if (!roots.includes(file.split("/")[0]!)) continue;
    let text: string;
    try {
      text = fs.readFileSync(
        path.join(runtime.paths.goalCheckout, file),
        "utf8",
      );
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const lines =
      text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    if (isTestPath(file)) {
      scope.testFiles += 1;
      scope.testLines += lines;
    } else {
      scope.sourceFiles += 1;
      scope.sourceLines += lines;
    }
  }
  return scope;
}

/** The code map and its scope: the two pack fields the checkout's size informs. */
export async function contextCodeMapFields(
  runtime: KernelRuntime,
): Promise<{ codeMap: string[]; scope?: CodeScope }> {
  // One listing serves both fields; spawn latency stacks under load.
  let listed: Promise<string[] | undefined> | undefined;
  const list = () => (listed ??= checkoutFiles(runtime));
  const codeMap = await contextCodeMap(runtime, list);
  const scope = await contextScope(runtime, codeMap, list);
  return scope ? { codeMap, scope } : { codeMap };
}

interface StepListRun {
  records: StepRecord[];
  failure?: IngestionResult;
}

/** Runs one list of unfinished steps in order, stopping at the first failure. */
async function runStepList(
  runtime: KernelRuntime,
  iteration: number,
  steps: IngestionStepConfig[],
  records: StepRecord[],
): Promise<StepListRun> {
  let current = records;
  for (const step of steps) {
    if (hasStopFile(runtime)) return { records: current };
    if (isStepFinished(step, current, runtime)) continue;
    const failure = await runGenericIngestionStep(runtime, iteration, step);
    if (failure.cause) {
      return { records: current, failure };
    }
    const missing = missingDeliverable(step, runtime);
    if (missing !== undefined) {
      return { records: current, failure: { cause: missing, step: step.id } };
    }
    current = await runtime.store.listRecords();
  }
  return { records: current };
}

/**
 * A launch that ends ingestion with no runnable gate merges unverified code,
 * so it stops unless the repo config opts out. The same requirement is checked
 * by the launch before dispatch, where a plan or pending steer skips this
 * ingestion sequence entirely.
 */
function gateAbsence(runtime: KernelRuntime): IngestionResult {
  const cause = missingGateCause(runtime);
  return cause === undefined ? {} : { cause };
}

/**
 * Runs the configured steps in list order, skipping the ones a previous pass
 * already finished and the class-gated ones this goal skips. The classifier
 * names the class the later gates read; the infra step writes the gates and
 * status the kernel runs by; the scout writes the code map the packs carry.
 * `runFront` itself is not invoked here: the caller runs the classifier and
 * leaves the post-classification step list to this module.
 */
export async function runIngestionSteps(
  runtime: KernelRuntime,
  iteration: number,
  // Callers that already carry a class (`runFront` on a pre-classified goal)
  // resume the steps; callers that still need the classifier only record the
  // goal-branch fact now.
  resumeClass = false,
): Promise<IngestionResult> {
  reloadConfigsIfChanged(runtime);
  const steps = ingestionSteps(runtime);
  let records = await runtime.store.listRecords();
  const frontIndex = steps.findIndex((step) => step.id === "front");
  const branch = steps[0];
  if (branch?.id === "branch" && !isStepFinished(branch, records, runtime)) {
    await runBranchStep(runtime, iteration);
    records = await runtime.store.listRecords();
  }
  // Steps before the classifier run without a `when`: the schema rejects one
  // there because the class does not exist until the classifier runs.
  const before = await runStepList(
    runtime,
    iteration,
    steps.slice(0, frontIndex).filter((step) => step.id !== "branch"),
    records,
  );
  if (before.failure) return before.failure;
  let goalClass: IngestionWhenClass | undefined;
  try {
    goalClass = readFrontClass(runtime)?.class;
  } catch (err) {
    if (err instanceof FrontClassError) {
      return { cause: err.message, step: "front" };
    }
    throw err;
  }
  // Nothing class-gated runs before the classifier, and a fresh classifier's
  // steps run on the call that follows it, never an earlier one.
  if (goalClass === undefined || !resumeClass) return {};
  const after = await runStepList(
    runtime,
    iteration,
    steps
      .slice(frontIndex + 1)
      .filter((step) => !shouldSkipStep(step, goalClass)),
    before.records,
  );
  return after.failure ?? gateAbsence(runtime);
}
