/** The derive entry point. */

import { reduceTask } from "../derive-task.js";
import { deriveCicdIncidents } from "../dev-cicd-incidents.js";
import type { DevCicdGateCatalog } from "../dev-cicd-types.js";
import { bySeq } from "../record-time.js";
import type {
  EpicState,
  FlowDefinition,
  State,
  StepRecord,
  TaskFile,
  TaskState,
  TaskStatus,
} from "../types.js";
import {
  addOrphanTaskStates,
  applySubarchitectDecisions,
  buildTaskStates,
  closeEpics,
  hasArchitectDecision,
  ingestionInterrupted,
  latestIteration,
  reduceOrphans,
  reduceTasks,
  settleGoal,
} from "./state.js";

/**
 * Pure, idempotent state derived from task files plus append-only records —
 * the whole crash-recovery story is calling this again. Unfinished records
 * (started, no end) are orphans: they contribute nothing, so the same step is
 * redispatched after the worktree is reconciled.
 *
 * `flows` is the configured flow catalog; an unconfigured flow reduces empty.
 * `gateCatalog` is the optional resolved repo gate catalog for CI/CD incident
 * matching. Callers with a runtime use `deriveForRuntime` in `runtime-derive.ts`.
 */
export function derive(
  tasks: TaskFile[],
  records: StepRecord[],
  flows: Record<string, FlowDefinition> = {},
  gateCatalog?: DevCicdGateCatalog,
): State {
  return deriveWithTaskReducer(reduceTask, tasks, records, flows, gateCatalog);
}

export function deriveWithTaskReducer(
  reducer: typeof reduceTask,
  tasks: TaskFile[],
  records: StepRecord[],
  flows: Record<string, FlowDefinition>,
  gateCatalog?: DevCicdGateCatalog,
): State {
  const sorted = [...records].sort(bySeq);
  const iteration = latestIteration(sorted);
  const hasArchitectDecisionThisIteration = hasArchitectDecision(
    sorted,
    iteration,
  );

  const statuses = new Map<string, TaskStatus>();
  const reductions = reduceTasks(tasks, sorted, flows, statuses, reducer);
  const orphans = reduceOrphans(
    sorted,
    new Set(tasks.map((task) => task.slug)),
    flows,
    statuses,
    reducer,
  );

  const taskStates: Record<string, TaskState> = {};
  const epics: Record<string, EpicState> = {};
  buildTaskStates(tasks, sorted, statuses, reductions, taskStates, epics);
  addOrphanTaskStates(orphans, taskStates);

  applySubarchitectDecisions(sorted, epics);
  closeEpics(epics, taskStates);

  const goal = settleGoal(sorted, epics, taskStates);
  const {
    concern: cicdConcern,
    coalesced: cicdCoalesced,
    escalationsDue: cicdEscalationsDue,
  } = deriveCicdIncidents(
    tasks,
    sorted,
    new Map(
      Object.entries(taskStates).map(([slug, task]) => [slug, task.status]),
    ),
    gateCatalog,
  );
  // A decided iteration resumes only for the ready work its decision left. One
  // that died inside ingestion never reached its decision: the pass still owes
  // that iteration both the rest of the sequence and the boundary, so a
  // relaunch resumes it rather than opening and summarising the next one.
  const interrupted =
    goal === "active" &&
    iteration > 0 &&
    (hasArchitectDecisionThisIteration
      ? Object.values(taskStates).some((task) => task.status === "ready")
      : ingestionInterrupted(sorted, iteration));
  return {
    goal,
    iteration,
    terminal: goal !== "active",
    interrupted,
    ...(cicdConcern ? { cicdConcern } : {}),
    ...(cicdCoalesced.length > 0 ? { cicdCoalesced } : {}),
    ...(cicdEscalationsDue.length > 0 ? { cicdEscalationsDue } : {}),
    tasks: taskStates,
    epics,
  };
}
