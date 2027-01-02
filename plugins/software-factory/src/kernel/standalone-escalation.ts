/**
 * Standalone escalation decisions: a standalone task escalates to the bigger
 * flow only once its final decision settles — a stopping park (`blocked`,
 * `moot`, `do-not-integrate`) or an accepted `ending.upscope` from the flow's
 * last agent step.
 */

import {
  escalateFrontClassToBigger,
  frontTaskClass,
  readFrontClass,
} from "./flow-context-front.js";
import { flowOf } from "./flow-context-step.js";
import { outputKindForName, taskOutputKindForStep } from "./output-kind.js";
import { bySeq } from "./record-time.js";
import { agentSteps } from "./review.js";
import { revisionStart } from "./revision-start.js";
import { isStandaloneStopCause } from "./task-ending.js";
import type {
  Cause,
  FlowDefinition,
  KernelRuntime,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";

/**
 * The last agent step's latest ended record in the task's current revision
 * when its decision accepted the work (`pass`) and raised `ending.upscope`.
 */
export function acceptedLastAgentUpscope(
  records: readonly StepRecord[],
  slug: string,
  flow: FlowDefinition,
  revision: number,
): StepRecord | undefined {
  const lastStep = agentSteps(flow).at(-1);
  if (lastStep === undefined) return undefined;
  const mine = records.filter((rec) => rec.slug === slug);
  const owned = mine.slice(revisionStart(revision, mine));
  const latest = owned
    .filter(
      (rec) =>
        rec.actor === "agent" &&
        rec.endedAt !== undefined &&
        rec.step === lastStep.id &&
        rec.stop?.kind !== "truncated" &&
        rec.outcome !== undefined,
    )
    .sort(bySeq)
    .at(-1);
  if (latest?.outcome === undefined) return undefined;
  const kind =
    latest.outputKind !== undefined
      ? outputKindForName(latest.outputKind)
      : taskOutputKindForStep(lastStep);
  if (kind.decide(latest.outcome)?.kind !== "pass") return undefined;
  return kind.upscope(latest.outcome) !== undefined ? latest : undefined;
}

/** Rewrites `class.yaml` to `bigger` when a standalone task parks with a stopping cause. */
export function settleStandaloneStopEscalation(
  runtime: KernelRuntime,
  task: TaskFile,
  cause: Cause | undefined,
): void {
  if (!isStandaloneStopCause(cause?.kind)) return;
  if (frontTaskClass(runtime, task) !== undefined) {
    escalateFrontClassToBigger(runtime);
  }
}

/** Rewrites `class.yaml` to `bigger` when a landed standalone task's last agent accepted an upscope. */
export function settleStandaloneUpscopeEscalation(
  runtime: KernelRuntime,
  task: TaskFile,
  records: readonly StepRecord[],
): void {
  if (frontTaskClass(runtime, task) === undefined) return;
  const flow = flowOf(runtime, task);
  if (
    acceptedLastAgentUpscope(records, task.slug, flow, task.revision) !==
    undefined
  ) {
    escalateFrontClassToBigger(runtime);
  }
}

/**
 * True when the front's standalone task has reached a settled escalation:
 * either `class.yaml` was already rewritten to `bigger`, the task parked with
 * a stopping cause, or it landed with an accepted upscope from its last agent.
 * Rewrites `class.yaml` when escalation is derived from records so resume and
 * the architect boundary see the bigger class.
 */
export function standaloneEscalationReached(
  runtime: KernelRuntime,
  state: State,
  tasks: readonly TaskFile[],
  records: readonly StepRecord[],
): boolean {
  let cls: ReturnType<typeof readFrontClass>;
  try {
    cls = readFrontClass(runtime);
  } catch {
    return false;
  }
  if (cls === null) return false;
  if (cls.class === "bigger") return true;
  if (cls.slug === undefined) return false;
  const taskState = state.tasks[cls.slug];
  if (taskState === undefined) return false;
  if (
    taskState.status === "parked" &&
    isStandaloneStopCause(taskState.cause?.kind)
  ) {
    escalateFrontClassToBigger(runtime);
    return true;
  }
  const landed =
    taskState.status === "merged" ||
    (taskState.status === "finished" &&
      taskState.cause?.kind !== "already-done");
  if (!landed) return false;
  const task = tasks.find((entry) => entry.slug === cls.slug);
  if (task === undefined) return false;
  const flow = runtime.configs.process.flows[task.flow];
  if (flow === undefined) return false;
  if (
    acceptedLastAgentUpscope(records, task.slug, flow, task.revision) ===
    undefined
  ) {
    return false;
  }
  escalateFrontClassToBigger(runtime);
  return true;
}
