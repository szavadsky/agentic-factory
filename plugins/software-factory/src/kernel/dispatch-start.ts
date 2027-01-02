/**
 * Starting one dispatch action: the transient-fault quarantine, the async
 * agent turn with its completion hook, and the terminal script steps.
 */

import type { Lease } from "../core/lease-store-types.js";
import { logger } from "../core/logger.js";
import { errorMessage } from "../core/text.js";
import { makeCause } from "./cause.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import { classifyInfraFault } from "./fault-class.js";
import { settleSetupFault } from "./dispatch-setup-fault.js";
import {
  FAULT_RETRY_COUNT,
  faultRetryDelayMs,
  isFaultDown,
  isRetryableFaultCause,
  setupFaultTarget,
} from "./fault-policy.js";
import type { DispatchState } from "./dispatch-types.js";
import type { ActionSlotHolds, AgentLease } from "./flow-types.js";
import type { TaskActionResult } from "./flow.js";
import { executeTaskAction } from "./flow.js";
import { flowRevisionOf } from "./flow-revision.js";
import type { InfraIncident } from "./infra-types.js";
import { adjudicateKernelException } from "./infra-verdict.js";
import type { MergeResult } from "./integrate.js";
import { hasStopFile } from "./launch-bounds.js";
import {
  handleDiskFullFault,
  hasOwnerOnlyFault,
  isDiskFullError,
  isDiskFullText,
} from "./owner-only-faults.js";
import { appendPark, scriptMeta } from "./record.js";
import { taskArchitect } from "./tasks.js";
import {
  invalidateAgentGate,
  releaseAgentGate,
  reserveAgentGate,
} from "./turn-slots.js";
import type {
  Action,
  KernelRuntime,
  ParkEvidence,
  TaskFile,
  TaskState,
} from "./types.js";
import { taskBranchNameIfKnown } from "./worktree.js";
import { reseedWorktree } from "./worktree/merge-ref.js";
import { unrelatedHistoryOf } from "./worktree/unrelated-history.js";

/**
 * Re-dispatch delays for a task whose tiers all ended on transient infra, in
 * order. The harness already retried each tier inside its own policy; these are
 * the wave's remaining chances to keep the iteration alive before the fault
 * names the launch stop.
 */
export const INFRA_REDISPATCH_DELAYS_MS: readonly number[] = [1_000, 2_000];

type EndedAction =
  | { reason: "infra"; cause: string; details?: string; retry?: boolean }
  | { reason: "cancelled" }
  | undefined;

function agentStop(result: TaskActionResult | MergeResult): EndedAction {
  if ("infra" in result && result.infra) {
    const retry = "retry" in result.infra ? result.infra.retry : undefined;
    return {
      reason: "infra",
      cause: result.infra.cause,
      ...(result.infra.details ? { details: result.infra.details } : {}),
      ...(retry === false ? { retry: false } : {}),
    };
  }
  if ("cancelled" in result && result.cancelled) return { reason: "cancelled" };
  return undefined;
}

/**
 * A throwing action records the crash as an infra stop and names the task; the
 * launch and its siblings keep going. Recording failure must not mask the
 * original crash, so it is logged and the crash cause is still returned.
 */
async function recordCrash(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  err: unknown,
): Promise<string> {
  const message = errorMessage(err);
  const cause = `crash: ${message}`;
  try {
    await state.runtime.store.appendRecord(
      scriptMeta(
        state.iteration,
        action.kind === "step" ? action.step : action.kind,
        {
          slug: action.slug,
          round: taskState.round,
        },
      ),
      {
        ok: false,
        cause: makeCause("error", cause),
        stop: { kind: "infra", cause: "crash", details: message },
      },
    );
  } catch (storeErr) {
    logger.warn(
      `[factory] recordCrash: failed to record crash for "${action.slug}": ${errorMessage(storeErr)}; original crash: ${message}`,
    );
  }
  return cause;
}

/**
 * The evidence handed to the adjudicator and parked with a red verdict: where
 * the exception surfaced, what it was, and the merge that was refused for
 * unrelated history.
 */
function kernelExceptionEvidence(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  err: unknown,
): string {
  const lines = [
    `source: ${action.kind === "step" ? action.step : action.kind} "${action.slug}" round ${taskState.round} of iteration ${state.iteration}`,
    `exception: ${errorMessage(err)}`,
  ];
  const unrelated = unrelatedHistoryOf(err);
  if (unrelated) {
    lines.push(
      `merge refused: ${unrelated.ref} into worktree ${unrelated.worktree} (no shared ancestor)`,
    );
  }
  return lines.join("\n");
}

function faultBucket(storedCause: string): "outage" | "setup" | "crash" {
  if (classifyInfraFault(storedCause) === "outage") return "outage";
  const at = storedCause.indexOf(":");
  const head = (at < 0 ? storedCause : storedCause.slice(0, at)).trim();
  return head === "setup" ? "setup" : "crash";
}

/** Records one fault for its slug; outage, setup, and step-crash causes retry with growing pauses. */
export function noteInfra(
  state: DispatchState,
  slug: string,
  cause: string,
  details?: string,
  opts?: { retry?: boolean; step?: string },
): void {
  const prev = state.infra.get(slug);
  const storedCause = details ? `${cause}: ${details}` : cause;
  const bucket = faultBucket(storedCause);
  const retries =
    prev !== undefined && faultBucket(prev.cause) === bucket ? prev.retries : 0;
  const down =
    bucket === "setup" &&
    isFaultDown(state.runtime, "setup", setupFaultTarget(state.runtime));
  const retry =
    opts?.retry !== false &&
    !down &&
    !hasOwnerOnlyFault(state.runtime) &&
    isRetryableFaultCause(storedCause) &&
    retries < FAULT_RETRY_COUNT;
  const dueAt = retry
    ? state.now() + faultRetryDelayMs(state.runtime, retries)
    : undefined;
  state.infra.set(slug, {
    cause: storedCause,
    retries,
    due: false,
    retry,
    ...(dueAt !== undefined ? { dueAt } : {}),
    ...(opts?.step !== undefined ? { step: opts.step } : {}),
  });
}

/** A due retry is dispatchable; a frozen or unpaid backoff is not. */
export function dispatchable(state: DispatchState, slug: string): boolean {
  const fault = state.infra.get(slug);
  return fault === undefined || fault.due;
}

function stopKernelException(
  state: DispatchState,
  slug: string,
  cause: string,
): void {
  noteInfra(state, slug, cause, undefined, { retry: false });
}

function settleEnded(
  state: DispatchState,
  slug: string,
  ended: EndedAction,
  step?: string,
): void {
  if (ended?.reason === "infra") {
    const opts = {
      ...(step !== undefined ? { step } : {}),
      ...(ended.retry === false ? { retry: false } : {}),
    };
    noteInfra(state, slug, ended.cause, ended.details, opts);
  } else if (ended?.reason === "cancelled") state.cancelled = true;
  else state.infra.delete(slug);
}

/** The evidence parked for a task stopped on an infra verdict. */
function infraParkEvidence(
  runtime: KernelRuntime,
  slug: string,
  verdict: ParkEvidence["verdict"],
  commit?: string,
): ParkEvidence {
  const branch = taskBranchNameIfKnown(runtime, slug);
  return {
    step: "infra",
    verdict,
    ...(branch ? { branch } : {}),
    ...(commit ? { commit } : {}),
  };
}

/**
 * Consults the adjudicator once per slug and launch for a crash no retry can
 * clear. A resumable verdict leaves a fault that stops the launch cleanly; a
 * red verdict parks the task with the evidence; a retry verdict recovers the
 * workspace and lets the action be re-proposed exactly once.
 */
async function settleKernelException(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  task: TaskFile,
  err: unknown,
  cause: string,
): Promise<void> {
  const slug = action.slug;
  if (
    state.cancelled ||
    hasStopFile(state.runtime) ||
    state.infraConsultedSlugs.has(slug)
  ) {
    return stopKernelException(state, slug, cause);
  }
  state.infraConsultedSlugs.add(slug);
  const evidence = kernelExceptionEvidence(state, action, taskState, err);
  let adjudication: Awaited<ReturnType<typeof adjudicateKernelException>>;
  try {
    adjudication = await adjudicateKernelException(
      state.runtime,
      state.iteration,
      evidence,
    );
  } catch (consultErr) {
    logger.warn(
      `[factory] kernel exception adjudication for "${slug}" threw: ${errorMessage(consultErr)}; keeping the stop resumable`,
    );
    return stopKernelException(state, slug, cause);
  }
  if (adjudication.cancelled) {
    if (hasStopFile(state.runtime))
      return stopKernelException(state, slug, cause);
    state.cancelled = true;
    return;
  }
  if (adjudication.infra) {
    logger.warn(
      `[factory] kernel exception adjudication for "${slug}" failed: ${adjudication.infra.details ?? adjudication.infra.cause}; keeping the stop resumable`,
    );
    return stopKernelException(state, slug, cause);
  }
  await settleKernelIncident(
    state,
    action,
    taskState,
    task,
    err,
    cause,
    evidence,
    adjudication.incident,
  );
}

async function settleKernelIncident(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  task: TaskFile,
  err: unknown,
  cause: string,
  evidence: string,
  incident: InfraIncident | undefined,
): Promise<void> {
  const slug = action.slug;
  const fix = incident?.fix
    ? `${incident.fix.layer} ${incident.fix.path}: ${incident.fix.summary}`
    : undefined;
  if (incident?.verdict === "red") {
    try {
      await appendPark(
        state.runtime.store,
        {
          iteration: state.iteration,
          slug,
          round: taskState.round,
          revision: task.revision,
          architect: taskArchitect(task),
          ...(state.runtime.configs.process.flows[task.flow] !== undefined
            ? {
                flowRevision: flowRevisionOf(
                  state.runtime.configs.process.flows[task.flow]!,
                ),
              }
            : {}),
        },
        makeCause(
          "blocked",
          `kernel exception adjudicated really red by the infra agent: ${evidence}${fix ? `\n${fix}` : ""}`,
        ),
        infraParkEvidence(
          state.runtime,
          slug,
          incident.verdict,
          taskState.commit,
        ),
      );
      state.infra.delete(slug);
    } catch (parkErr) {
      logger.warn(
        `[factory] failed to park "${slug}" after a red kernel exception: ${errorMessage(parkErr)}`,
      );
      stopKernelException(state, slug, cause);
    }
    return;
  }
  if (incident?.verdict === "infra" && incident?.handling === "retry") {
    try {
      const unrelated = unrelatedHistoryOf(err);
      if (unrelated) await reseedWorktree(unrelated.worktree, unrelated.ref);
      else reloadConfigsIfChanged(state.runtime);
    } catch (recoverErr) {
      logger.warn(
        `[factory] kernel exception recovery for "${slug}" failed: ${errorMessage(recoverErr)}`,
      );
      stopKernelException(state, slug, cause);
    }
    return;
  }
  logger.warn(
    `[factory] kernel exception for "${slug}": verdict "${incident?.verdict}", handling "${incident?.handling ?? "escalate"}", fix: ${fix ?? "none"}; keeping the stop resumable`,
  );
  stopKernelException(state, slug, cause);
}

async function settleActionResult(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  ended: EndedAction,
): Promise<void> {
  if (ended?.reason === "cancelled" && hasStopFile(state.runtime)) {
    state.infra.delete(action.slug);
    return;
  }
  if (hasOwnerOnlyFault(state.runtime)) {
    // An owner-only fault ends the launch directly; never retry or charge the task.
    state.infra.delete(action.slug);
    return;
  }
  if (ended?.reason === "infra" && ended.cause === "setup") {
    await settleSetupFault(state, action, taskState, ended.details, noteInfra);
    return;
  }
  if (ended?.reason === "infra" && isDiskFullText(ended.details ?? "")) {
    const recovery = handleDiskFullFault(state.runtime, {
      paths: [state.runtime.paths.worktreeRoot],
    });
    if (recovery.recovered) {
      state.infra.delete(action.slug);
      return;
    }
    if (recovery.fault) return;
  }
  settleEnded(
    state,
    action.slug,
    ended,
    action.kind === "step" ? action.step : undefined,
  );
}

async function executeAndRecord(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  task: TaskFile,
  holds?: ActionSlotHolds,
): Promise<boolean> {
  try {
    const result = await executeTaskAction(
      state.runtime,
      task,
      action,
      state.iteration,
      taskState,
      state.opts.signals,
      holds,
    );
    if ("deferred" in result && result.deferred) return true;
    await settleActionResult(state, action, taskState, agentStop(result));
    return false;
  } catch (err) {
    if (hasOwnerOnlyFault(state.runtime)) {
      state.infra.delete(action.slug);
      return false;
    }
    if (isDiskFullError(err)) {
      const recovery = handleDiskFullFault(state.runtime, {
        paths: [state.runtime.paths.worktreeRoot],
      });
      if (recovery.recovered) {
        state.infra.delete(action.slug);
        return false;
      }
      if (recovery.fault) return false;
    }
    const cause = await recordCrash(state, action, taskState, err);
    await settleKernelException(state, action, taskState, task, err, cause);
    return false;
  }
}

/** Starts an async turn; its promise settles the slug's quarantine when done and releases the reservation. */
export function startAction(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  task: TaskFile,
  agent: boolean,
  script?: Lease,
): void {
  const stepAgent = agent && action.kind === "step";
  const ticket = stepAgent ? reserveAgentGate(state.agentGate) : undefined;
  const agentLease: AgentLease = {};
  const holds: ActionSlotHolds = {
    ...(script !== undefined ? { script } : {}),
    ...(state.slotWake ? { notify: () => state.slotWake?.notify() } : {}),
    ...(state.agentGate && stepAgent
      ? { agentGate: state.agentGate, agentLease }
      : {}),
    ...(ticket !== undefined ? { agentTicket: ticket } : {}),
  };
  const newStarted = agent && !state.started.has(action.slug);
  const countedTurn = action.kind === "step";
  const promise = executeAndRecord(state, action, taskState, task, holds)
    .then((deferred) => {
      if (deferred && countedTurn) state.taskTurnsStarted -= 1;
    })
    .finally(() => {
      if (stepAgent) releaseAgentGate(state.agentGate, ticket);
      state.running.delete(action.slug);
      script?.releaseSync();
      if (agentLease.release !== undefined) {
        if (state.agentGate !== undefined) invalidateAgentGate(state.agentGate);
        const release = agentLease.release;
        delete agentLease.release;
        release();
        state.slotWake?.notify();
      }
      if (agentLease.acquired && state.agentGate) {
        state.agentGate.open = true;
        state.slotWake?.notify();
      }
    });
  state.running.set(action.slug, { promise, agent, newStarted, countedTurn });
  if (newStarted) state.started.add(action.slug);
  if (countedTurn) state.taskTurnsStarted += 1;
}

/** Park and finish are terminal script steps: they never start work, so they run while draining. */
export async function runTerminalAction(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  task: TaskFile,
): Promise<void> {
  await executeAndRecord(state, action, taskState, task, {
    ...(state.slotWake ? { notify: () => state.slotWake?.notify() } : {}),
  });
}
