/** Record-context facts `factory validate` reads beside a record outcome. */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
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
import type { FlowStep, ProcessConfig } from "../../kernel/types.js";
import type { StartedMeta } from "./types.js";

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
export function outcomeRecordsDir(abs: string): string | undefined {
  const recordDir = outcomeRecordDir(abs);
  return recordDir ? path.dirname(recordDir) : undefined;
}

/**
 * The record facts an outcome is judged with: the record beside it, and the
 * acceptance call's own step launch count. Reads the records tree once so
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
