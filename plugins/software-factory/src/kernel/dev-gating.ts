/**
 * Development-lane gating: a whole-build or plan-invalidating blocker holds
 * new author (implementer) turns while checks, merges, QA, review, resolution
 * and terminal work may still dispatch. CI/CD concerns and PM concern holds
 * share this admission rule.
 */
import { isImplementerFlowStep } from "./change-summary.js";
import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import { concernIdentitiesForRecord } from "./concern-identities.js";
import type {
  Action,
  FlowDefinition,
  State,
  StepRecord,
  TaskFile,
  TaskState,
} from "./types.js";

const NO_DEV_GATES: ReadonlySet<string> = new Set();

/** Whether the task is an exempt lane that always runs under a hold. */
function exemptFromHold(task: Pick<TaskFile, "kind" | "type">): boolean {
  return task.kind === "spike" || task.type === CICD_REPAIR_TYPE;
}

/** Whether a flow step names an implementer (author) turn. */
function isAuthorStep(
  flow: FlowDefinition | undefined,
  stepId: string,
): boolean {
  const step = flow?.steps.find((candidate) => candidate.id === stepId);
  return isImplementerFlowStep(step);
}

/** Whether a proposed action starts an author (implementer) turn. */
export function startsAuthorTurn(
  task: Pick<TaskFile, "flow">,
  action: Action,
  flows: Record<string, FlowDefinition>,
): boolean {
  if (action.kind !== "step") return false;
  return isAuthorStep(flows[task.flow], action.step);
}

/** Whether the task's next phase starts an author (implementer) turn. */
export function phaseStartsAuthorTurn(
  task: Pick<TaskState, "flow" | "phase" | "park" | "pendingSignal">,
  flows: Record<string, FlowDefinition>,
): boolean {
  if (task.park !== undefined || task.pendingSignal !== undefined) return false;
  return isAuthorStep(flows[task.flow], task.phase);
}

/** Whether the task resolves a gating concern by owning or fixing it. */
function resolvesGatingConcern(
  task: Pick<TaskFile, "concerns" | "fixes">,
  gates: ReadonlySet<string>,
): boolean {
  if (gates.size === 0) return false;
  return [...(task.concerns ?? []), ...(task.fixes ?? [])].some((id) =>
    gates.has(id),
  );
}

/**
 * Whether a task may start an author turn while the given concerns gate
 * development: spikes, the kernel's CI/CD repair task, and resolution work
 * go; every other development task waits.
 */
export function allowedWhileGated(
  task: Pick<TaskFile, "kind" | "type" | "concerns" | "fixes">,
  gates: ReadonlySet<string>,
): boolean {
  if (gates.size === 0) return true;
  if (exemptFromHold(task)) return true;
  return resolvesGatingConcern(task, gates);
}

/**
 * Admission predicate combining the CI/CD priority path and concern gates.
 * A gating hold blocks new author (implementer) turns only: checks, merges,
 * QA, review, resolution and terminal actions run, while spikes and the
 * CI/CD repair task author freely. An advisory (`blocking: false`) concern
 * holds nobody, its raiser included.
 */
export function devLaneAllows(
  task: Pick<
    TaskFile,
    "slug" | "kind" | "type" | "concerns" | "fixes" | "flow"
  >,
  action: Action,
  state: Pick<State, "cicdConcern">,
  flows: Record<string, FlowDefinition>,
  gates: ReadonlySet<string> = NO_DEV_GATES,
): boolean {
  if (exemptFromHold(task)) return true;
  if (!startsAuthorTurn(task, action, flows)) return true;
  if (state.cicdConcern && state.cicdConcern.blocking !== false) return false;
  return allowedWhileGated(task, gates);
}

/**
 * Concern identities of gating CI/CD escalations: an incident whose repair
 * closed unmerged keeps development held until the concern it filed into the
 * funnel is resolved.
 */
export function gatingCicdConcerns(
  records: readonly StepRecord[],
): Set<string> {
  const ids = new Set<string>();
  for (const rec of records) {
    if (rec.cicdEscalation?.gating !== true) continue;
    for (const concern of rec.outcome?.concerns ?? []) {
      for (const id of concernIdentitiesForRecord(rec, concern)) ids.add(id);
    }
  }
  return ids;
}
