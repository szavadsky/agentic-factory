/**
 * Development-lane gating: a whole-build or plan-invalidating blocker
 * preempts development, continuations included, while resolution work and
 * spikes may still dispatch. CI/CD concerns and PM concern holds share this
 * admission rule.
 */
import { CICD_REPAIR_TYPE } from "./cicd-repair-types.js";
import { concernIdentitiesForRecord } from "./concern-identities.js";
import type { State, StepRecord, TaskFile } from "./types.js";

const NO_DEV_GATES: ReadonlySet<string> = new Set();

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
 * Whether a task may dispatch while the given concerns gate development:
 * spikes, the kernel's CI/CD repair task, and resolution work go; every other
 * development task waits, including a started task's continuation.
 */
export function allowedWhileGated(
  task: Pick<TaskFile, "kind" | "type" | "concerns" | "fixes">,
  gates: ReadonlySet<string>,
): boolean {
  if (gates.size === 0) return true;
  if (task.kind === "spike" || task.type === CICD_REPAIR_TYPE) return true;
  return resolvesGatingConcern(task, gates);
}

/**
 * Admission predicate combining the CI/CD priority path and concern gates.
 * A gating CI/CD concern admits only the repair task and spikes. An advisory
 * (`blocking: false`) concern never holds other development dispatch, but
 * holds its raising task until its dev pipeline finishes (the pipeline runs
 * in that task's worktree).
 */
export function devLaneAllows(
  task: Pick<TaskFile, "slug" | "kind" | "type" | "concerns" | "fixes">,
  state: Pick<State, "cicdConcern">,
  gates: ReadonlySet<string> = NO_DEV_GATES,
): boolean {
  if (task.kind === "spike" || task.type === CICD_REPAIR_TYPE) return true;
  if (state.cicdConcern && state.cicdConcern.blocking !== false) return false;
  if (
    state.cicdConcern &&
    state.cicdConcern.pipelineSeq === undefined &&
    state.cicdConcern.slug === task.slug
  )
    return false;
  return allowedWhileGated(task, gates);
}

/**
 * Whether a confirmed blocking CI/CD concern or a gating escalation (an
 * orphaned skip) currently holds dispatch: either drains to the one budgeted
 * boundary. An advisory concern (`blocking: false`) never holds it.
 */
export function hasGatingCicd(
  concern: Pick<State, "cicdConcern">["cicdConcern"],
  gates: ReadonlySet<string>,
  records: readonly StepRecord[],
): boolean {
  if (concern !== undefined && concern.blocking !== false) return true;
  const escalationGates = gatingCicdConcerns(records);
  return [...gates].some((id) => escalationGates.has(id));
}

/**
 * Concern identities of gating CI/CD escalations: an incident whose repair
 * closed unmerged keeps development blocked until the concern it filed into
 * the funnel is resolved.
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
