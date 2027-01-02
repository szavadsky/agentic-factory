/**
 * The tech lead's call for the architect: derived from his accepted review
 * records and the architect turns that answered them, so a restart gives the
 * same call. The call survives until an accepted architect turn ends after it.
 */
import { makeCause } from "./cause.js";
import type {
  ArchitectReason,
  Cause,
  ExecutionReview,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";

interface PendingCall {
  mode: "brief" | "full";
  ask: string;
}

function acceptedReview(record: StepRecord): ExecutionReview | undefined {
  if (
    record.endedAt === undefined ||
    record.planCheckOrigin !== "execution-review" ||
    record.outcome?.status !== "done"
  )
    return undefined;
  return record.outcome.executionReview;
}

function acceptedArchitectTurn(record: StepRecord): boolean {
  return (
    record.endedAt !== undefined &&
    record.step === "architect" &&
    record.outcome?.status === "done"
  );
}

/** Whether any epic the derived state knows still owes work. */
export function activeEpics(state: Pick<State, "epics">): boolean {
  return Object.values(state.epics).some((epic) => !epic.done);
}

/**
 * The last accepted execution review after the last accepted architect turn
 * decides alone: `none` means no call. Brief unless the tech lead asked for
 * a full consult, a brief consult already ran since the last full one, or
 * epics are active.
 */
export function pendingCall(
  records: readonly StepRecord[],
  activeEpics: boolean,
): PendingCall | undefined {
  const lastArchitect = records.findLast(acceptedArchitectTurn);
  const review = records.findLast(
    (record) =>
      acceptedReview(record) !== undefined &&
      (lastArchitect === undefined || record.seq > lastArchitect.seq),
  );
  const executionReview = review?.outcome?.executionReview;
  if (!review || !executionReview) return undefined;
  if (executionReview.consult === "none") return undefined;
  const full =
    executionReview.consult === "full" ||
    lastArchitect?.launchReason === "consult" ||
    activeEpics;
  return {
    mode: full ? "full" : "brief",
    ask: executionReview.ask ?? "",
  };
}

/** The pending call's cause, naming its mode and question. */
export function pendingCallCause(call: PendingCall): Cause {
  return makeCause(
    "boundary",
    `architect call pending (${call.mode}): ${call.ask}`,
  );
}

function unstartedTaskState(
  taskState: State["tasks"][string] | undefined,
): boolean {
  if (taskState === undefined) return true;
  if (taskState.started === true) return false;
  return taskState.status === "pending" || taskState.status === "ready";
}

/**
 * The architect's consult prompt variables: `consult` is `brief` only for a
 * brief call; `consult_ask` carries the call's question and every task on
 * hold with its question whenever a call is pending.
 */
export function consultPromptVars(opts: {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
  state: Pick<State, "epics" | "tasks">;
  reason: ArchitectReason;
}): { consult: string; consult_ask: string } {
  const call = pendingCall(opts.records, activeEpics(opts.state));
  if (!call) return { consult: "", consult_ask: "" };
  const held = opts.tasks
    .filter(
      (task) =>
        task.onHold !== undefined &&
        unstartedTaskState(opts.state.tasks[task.slug]),
    )
    .sort((a, b) => a.slug.localeCompare(b.slug));
  const lines = ["# Questions for the architect", "", call.ask, ""];
  if (held.length > 0) {
    lines.push("## Tasks on hold", "");
    for (const task of held)
      lines.push(`- \`${task.slug}\` — ${task.title}: ${task.onHold}`);
    lines.push("");
  }
  return {
    consult: opts.reason === "consult" ? "brief" : "",
    consult_ask: lines.join("\n"),
  };
}
