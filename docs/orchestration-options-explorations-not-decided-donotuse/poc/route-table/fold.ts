/**
 * Fold session: record -> sibling classifier event -> outcome -> route fold.
 */
import type {
  FlowDefinition,
  ReviewVerdict,
  StepRecord,
  TaskFile,
} from "../../../../plugins/software-factory/src/kernel/types.js";
import { recordToEvent } from "../task-statechart/classify.js";
import { adaptEvent } from "./adapter.js";
import {
  advanceAfter,
  apply,
  initial,
  type Flow,
  type TaskState,
} from "./engine.js";
import { makeFlow } from "./tables.js";

export interface TaskSummary {
  phase: string;
  round: number;
  parkKind?: string;
  pendingSignalKind?: string;
  verdict?: ReviewVerdict;
  decideCalls: number;
}

export function summaryOf(s: TaskState): TaskSummary {
  let phase = s.park
    ? "parked"
    : s.signal
      ? "decide"
      : s.pending && s.emptyFix.streak === 0
        ? "checks"
        : s.at;
  if (s.terminal) phase = "done";
  const out: TaskSummary = {
    phase,
    round: s.round,
    decideCalls: s.decideCalls,
  };
  if (!s.terminal && s.park) out.parkKind = s.park.kind;
  if (!s.terminal && !s.park && s.signal) out.pendingSignalKind = s.signal.kind;
  if (s.verdict !== undefined) out.verdict = s.verdict;
  return out;
}

function revisionStart(revision: number, records: readonly StepRecord[]): number {
  if (revision === 0) return 0;
  let start = 0;
  records.forEach((rec, index) => {
    if (rec.step === "park" && rec.endedAt && (rec.revision ?? 0) < revision)
      start = index + 1;
  });
  return start;
}

export interface FoldSession {
  send(record: StepRecord): TaskSummary;
  summary(): TaskSummary;
  snapshot(): any;
}

export function createFoldSession(
  task: TaskFile,
  flowDef: FlowDefinition,
  options: { routes?: Flow["routes"] } = {},
): FoldSession {
  const flow = makeFlow(flowDef, task.kind, {
    nogit: task.nogit === true,
    routes: options.routes,
  });
  const state = initial(flow);
  return {
    send(record: StepRecord): TaskSummary {
      const event = recordToEvent(record, flowDef);
      const outcome = adaptEvent(event, flow);
      if (outcome) apply(flow, state, outcome);
      else advanceAfter(flow, state);
      return summaryOf(state);
    },
    summary(): TaskSummary {
      return summaryOf(state);
    },
    snapshot(): any {
      return { value: state.at, context: state };
    },
  };
}

export function foldTask(
  task: TaskFile,
  records: StepRecord[],
  flow: FlowDefinition,
): TaskSummary {
  const session = createFoldSession(task, flow);
  const start = revisionStart(task.revision, records);
  let summary = session.summary();
  for (const rec of records.slice(start)) summary = session.send(rec);
  return summary;
}
