/** Record-context facts `factory validate` reads beside a record outcome. */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { derive } from "../../kernel/derive.js";
import {
  isAcceptanceStep,
  isLastReviewCall,
  isValidateReviewStep,
  launchesBefore,
} from "../../kernel/review.js";
import {
  isLastStoppedTaskSettlerCall,
  isSettlerRecord,
} from "../../kernel/pending-signal.js";
import {
  createFolderStore,
  outcomeRecordDir,
  recordsGoalDir,
} from "../../kernel/store.js";
import type {
  FlowStep,
  ProcessConfig,
  StepRecord,
} from "../../kernel/types.js";
import type { StartedMeta } from "./types.js";
import { currentStep } from "../../kernel/steps.js";

/**
 * The step, sequence, architect, slug, revision and iteration a record
 * directory's `started.yaml` gives its outcome. Absent when the file is not in
 * a record directory; a broken record is an error, never a silently weaker
 * check.
 */
export function startedMeta(absPath: string): StartedMeta | undefined {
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
    signalKind?: unknown;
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
    step: currentStep(meta.step),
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
    ...(typeof meta.signalKind === "string"
      ? { signalKind: meta.signalKind }
      : {}),
  };
}

/**
 * The records directory an outcome's record lives in: the parent of the
 * record directory, when `started.yaml` sits beside the outcome. Undefined
 * for an outcome outside a record.
 */
export function outcomeRecordsDir(abs: string): string | undefined {
  const recordDir = outcomeRecordDir(abs);
  return recordDir ? path.dirname(recordDir) : undefined;
}

/** The kernel's settler last call: the reducer's settler calls before this record, against the flow's bound. */
async function isLastSettlerTurn(
  store: ReturnType<typeof createFolderStore>,
  records: readonly StepRecord[],
  started: StartedMeta,
  flows: ProcessConfig["flows"],
): Promise<boolean> {
  const tasks = await store.listTasks();
  const task = tasks.find((candidate) => candidate.slug === started.slug);
  const flow = task && flows[task.flow];
  if (!task || !flow) return false;
  const before = records.filter((rec) => rec.seq < started.seq);
  const calls = derive(tasks, before, flows).tasks[task.slug]?.settlerCalls;
  return isLastStoppedTaskSettlerCall(flow, calls ?? 0);
}

/**
 * The record facts an outcome is judged with: the record beside it, and the
 * settler's or acceptance's last-call flag. Reads the records tree once so
 * `debtClosed` ids and the step's earlier launches share it, in both the
 * repo's `records` layout and a goal's {@link recordsGoalDir} layout.
 */
export async function recordFacts(
  abs: string,
  started: StartedMeta | undefined,
  step: string,
  stepConfig: FlowStep | undefined,
  flowSteps: readonly FlowStep[] | undefined,
  hasDebt: boolean,
  process: ProcessConfig,
) {
  const recordsDir = outcomeRecordsDir(abs);
  const recordId = path.basename(outcomeRecordDir(abs) ?? path.dirname(abs));
  const own = started?.step === step ? started : undefined;
  const settler = own !== undefined && isSettlerRecord(own);
  const acceptance =
    !settler &&
    own !== undefined &&
    stepConfig !== undefined &&
    isAcceptanceStep(stepConfig);
  const goalDir = recordsDir ? await recordsGoalDir(recordsDir) : undefined;
  const store =
    recordsDir !== undefined && (hasDebt || settler || acceptance)
      ? createFolderStore(
          goalDir ?? path.dirname(recordsDir),
          undefined,
          process.taskTypes ?? {},
          undefined,
          recordsDir,
        )
      : undefined;
  const records = await store?.listRecords();
  let lastCall = false;
  if (settler) {
    lastCall =
      store !== undefined &&
      (await isLastSettlerTurn(store, records!, own, process.flows));
  } else if (
    acceptance &&
    // A validate review's `changes` goes to its adjudicator, not the author:
    // like the reducer, it is exempt from the last-call count.
    !(flowSteps !== undefined && isValidateReviewStep(flowSteps, step))
  ) {
    // A settler turn at this step spends the settler's bound, not the step's.
    const ownTurns = records?.filter((rec) => !isSettlerRecord(rec)) ?? [];
    lastCall = isLastReviewCall(
      stepConfig!,
      launchesBefore(ownTurns, own!).changeRequests,
    );
  }
  return { recordId, records, lastCall };
}
