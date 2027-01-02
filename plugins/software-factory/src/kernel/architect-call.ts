/**
 * The tech lead's call for the architect: derived from his accepted review
 * records and the architect turns that answered them, so a restart gives the
 * same call. It stands until an accepted architect turn ends after it.
 */

import type { PendingCall } from "./architect-call-types.js";
import type { ConsultContext } from "./boundary-types.js";
import { makeCause } from "./cause.js";
import { isCompletedExecutionReview } from "./execution-review-records.js";
import type { Cause, State, StepRecord, TaskFile } from "./types.js";

export type { PendingCall } from "./architect-call-types.js";

/** The architect's prompt for a brief consult. */
export const ARCHITECT_BRIEF_PROMPT = "architect-brief";

function acceptedArchitectTurn(record: StepRecord): boolean {
  return (
    record.endedAt !== undefined &&
    record.step === "architect" &&
    record.outcome?.status === "done"
  );
}

/**
 * What the newest accepted review since the last accepted architect turn asks
 * of the architect. That review decides alone: its `none` takes an earlier
 * call back.
 */
export function pendingCall(
  records: readonly StepRecord[],
): PendingCall | undefined {
  const answered = records.findLast(acceptedArchitectTurn)?.seq ?? -1;
  const review = records.findLast(
    (record) => record.seq > answered && isCompletedExecutionReview(record),
  )?.outcome?.executionReview;
  if (!review || review.consult === "none") return undefined;
  return {
    consult: review.consult,
    ask: review.ask ?? "",
    concerns: review.concerns.filter(({ action }) => action === "architect"),
  };
}

/**
 * Whether a call gets the brief consult: he asked for no more, the last
 * consult was a full one, the config has a flow for it, and no epic is active,
 * because its answer belongs to the architect who owns the epic.
 */
export function isBriefCall(
  call: PendingCall,
  context: Pick<ConsultContext, "records" | "runtime" | "state">,
): boolean {
  const { records, runtime, state } = context;
  return (
    call.consult === "brief" &&
    records.findLast(acceptedArchitectTurn)?.launchReason !== "consult" &&
    (runtime.configs.process.architecture.flows ?? []).some((flow) =>
      flow.when.includes("consult"),
    ) &&
    Object.values(state.epics).every((epic) => epic.done)
  );
}

/** The pending call as a stop or status cause. */
export function pendingCallCause(call: PendingCall): Cause {
  return makeCause("boundary", `architect call pending: ${call.ask}`);
}

/**
 * What waits for the architect: the tech lead's questions, the concerns he left
 * to him and every task on hold with its question; empty without a call.
 */
export function consultAsk(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  state: Pick<State, "tasks">,
): string {
  const call = pendingCall(records);
  if (!call) return "";
  const held = tasks.flatMap((task) => {
    const question = state.tasks[task.slug]?.onHold;
    return question === undefined
      ? []
      : [`- \`${task.slug}\` — ${task.title}: ${question}`];
  });
  return [
    call.ask,
    ...(call.concerns.length > 0
      ? [
          `## Concerns\n\n${call.concerns.map(({ id, reason }) => `- ${id}: ${reason}`).join("\n")}`,
        ]
      : []),
    ...(held.length > 0 ? [`## Tasks on hold\n\n${held.join("\n")}`] : []),
  ].join("\n\n");
}
