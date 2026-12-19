/**
 * foldTask: reduce a task's records through the compiled XState machine and
 * return the TaskReduction fields the PoC matches.
 */
import { createActor } from "xstate";
import type {
  FlowDefinition,
  ReviewVerdict,
  StepRecord,
  TaskFile,
} from "../../../../plugins/software-factory/src/kernel/types.js";
import { recordToEvent } from "./classify.js";
import { compileTaskFlow, type TaskFlow } from "./compile.js";

export interface TaskSummary {
  phase: string;
  round: number;
  parkKind?: string;
  pendingSignalKind?: string;
  verdict?: ReviewVerdict;
  decideCalls: number;
}

const machineCache = new WeakMap<object, ReturnType<typeof compileTaskFlow>>();

export function machineFor(flow: TaskFlow) {
  const cached = machineCache.get(flow);
  if (cached) return cached;
  const machine = compileTaskFlow(flow);
  machineCache.set(flow, machine);
  return machine;
}

/** Mirrors kernel revisionStart for records a task revision owns. */
function revisionStart(revision: number, records: readonly StepRecord[]): number {
  if (revision === 0) return 0;
  let start = 0;
  records.forEach((rec, index) => {
    if (rec.step === "park" && rec.endedAt && (rec.revision ?? 0) < revision) {
      start = index + 1;
    }
  });
  return start;
}

function settlePhase(snapshot: { value: unknown }): unknown {
  return snapshot.value;
}

export function summaryOfSnapshot(snapshot: any): TaskSummary {
  const value = settlePhase(snapshot);
  const context = snapshot.context;
  const out: TaskSummary = {
    phase: "done",
    round: context.round,
    decideCalls: context.decideCalls,
  };
  if (value === "done") {
    out.phase = "done";
  } else if (value === "parked") {
    out.phase = "parked";
    if (context.park) out.parkKind = context.park.kind;
  } else {
    let phase: string = context.phase;
    if (context.park) phase = "parked";
    else if (context.pendingSignal) phase = "decide";
    else if (context.pendingChecks && context.emptyFixStreak === 0)
      phase = "checks";
    out.phase = phase;
    if (context.park) out.parkKind = context.park.kind;
    if (!context.park && context.pendingSignal)
      out.pendingSignalKind = context.pendingSignal.kind;
  }
  if (context.verdict !== undefined) out.verdict = context.verdict;
  return out;
}

export interface FoldSession {
  /** Send one record through the machine; returns the current summary. */
  send(record: StepRecord): TaskSummary;
  summary(): TaskSummary;
  snapshot(): any;
}

/**
 * Incremental fold session over one task's own records (revision window
 * applied by the caller). The actor is created once and receives one event per
 * record; it runs no effects.
 */
export function createFoldSession(
  task: TaskFile,
  flow: TaskFlow,
): FoldSession {
  const machine = machineFor(flow);
  const actor = createActor(machine, {
    input: { kind: task.kind },
  }).start();
  return {
    send(record: StepRecord): TaskSummary {
      if (actor.getSnapshot().status === "done") {
        return summaryOfSnapshot(actor.getSnapshot());
      }
      const event = recordToEvent(record, flow as FlowDefinition);
      actor.send(event as never);
      return summaryOfSnapshot(actor.getSnapshot());
    },
    summary(): TaskSummary {
      return summaryOfSnapshot(actor.getSnapshot());
    },
    snapshot(): any {
      return actor.getSnapshot();
    },
  };
}

export function foldTask(
  task: TaskFile,
  records: StepRecord[],
  flow: TaskFlow,
): TaskSummary {
  const session = createFoldSession(task, flow);
  const start = revisionStart(task.revision, records);
  let summary = session.summary();
  for (const rec of records.slice(start)) {
    summary = session.send(rec);
  }
  return summary;
}

export function foldDetailed(
  task: TaskFile,
  records: StepRecord[],
  flow: TaskFlow,
): { summary: TaskSummary; snapshot: any } {
  const session = createFoldSession(task, flow);
  const start = revisionStart(task.revision, records);
  for (const rec of records.slice(start)) session.send(rec);
  const snapshot = session.snapshot();
  return { summary: summaryOfSnapshot(snapshot), snapshot };
}
