/**
 * The wave-end infra wait: the transient backoff, the wait-and-retry pause
 * and the infra stop. The fault classifier lives in `fault-class.ts`; this
 * module is the wave-end policy that applies it.
 */
import { makeCause } from "./cause.js";
import { settledTurns } from "./dispatch-state.js";
import type {
  DispatchResult,
  DispatchState,
  InfraFault,
} from "./dispatch-types.js";
import {
  classifyInfraFault,
  hasOutageFault,
  retryableInfraFaults,
} from "./fault-class.js";
import { faultRetryDelayMs } from "./fault-policy.js";
import {
  chargeInfraWait,
  infraWaitLimitDetail,
  infraWaitRemainingMs,
  stopFileCause,
  waitForInfraRetry,
  waitInfraBackoff,
} from "./launch-bounds.js";
import { ownerOnlyFault } from "./owner-only-faults.js";
import { STOPPED_TASK_SETTLER_STEP } from "./pending-signal.js";
import type { State } from "./types.js";

/** One wave result: the reason and turns. */
export function waveResult(
  state: DispatchState,
  reason: DispatchResult["reason"],
  turns: number,
  extra: Partial<DispatchResult> = {},
): DispatchResult {
  return {
    reason,
    turns,
    taskTurnsStarted: state.taskTurnsStarted,
    allReadyHeld: false,
    ...extra,
  };
}

export function infraStopResult(
  state: DispatchState,
  turns: number,
): DispatchResult {
  const ownerOnly = ownerOnlyStopResult(state, turns);
  if (ownerOnly) return ownerOnly;
  const causes = [...state.infra.entries()].map(
    ([slug, fault]) => `${slug}: ${fault.cause}`,
  );
  return waveResult(state, "infra", turns, {
    cause: makeCause("boundary", causes.join("; ")),
    infraOutage: hasOutageFault(state.infra.values()),
  });
}

/** Immediate, non-retrying wave end when an owner-only fault was recorded. */
export function ownerOnlyStopResult(
  state: DispatchState,
  turns: number,
): DispatchResult | undefined {
  const fault = ownerOnlyFault(state.runtime);
  if (!fault) return undefined;
  return waveResult(state, "infra", turns, {
    cause: makeCause("boundary", fault.message),
    infraOutage: false,
  });
}

/** The resumable wave end when the launch's total infra-wait budget is spent. */
function infraWaitLimitResult(
  state: DispatchState,
  turns: number,
): DispatchResult {
  return waveResult(state, "infra", turns, {
    cause: makeCause("boundary", infraWaitLimitDetail(state.runtime)),
    infraOutage: false,
  });
}

export async function maybeWaitForInfra(
  state: DispatchState,
  turnsUsed: number,
  draining: boolean,
): Promise<DispatchResult | "continue" | undefined> {
  const ownerOnly = ownerOnlyStopResult(state, turnsUsed);
  if (ownerOnly) return ownerOnly;
  const waiting = [...state.infra.values()].find(
    (fault) => fault.retry && !fault.due,
  );
  if (waiting && !draining) {
    const slept = await waitInfraBackoff(
      state.runtime,
      faultRetryDelayMs(state.runtime, waiting.retries),
      state.sleep,
    );
    if (slept === "limit") return infraWaitLimitResult(state, turnsUsed);
    waiting.due = true;
    waiting.retries += 1;
    return "continue";
  }
  if (
    state.infra.size === 0 ||
    draining ||
    state.runtime.configs.run.onInfra === "stop"
  ) {
    return undefined;
  }
  const retryable = await retryableInfraFaults(state);
  if (retryable.length === 0) return undefined;
  const waited = await waitForInfraRetry({
    runtime: state.runtime,
    signals: state.opts.signals,
    launchStartedAt: state.launchStartedAt,
    sleep: state.sleep,
  });
  if (waited === "retry") {
    for (const { fault } of retryable) {
      fault.due = true;
      fault.retries += 1;
    }
    return "continue";
  }
  if (waited === "stop-file") {
    return waveResult(state, "stop-file", turnsUsed, {
      cause: stopFileCause(state.runtime),
    });
  }
  if (waited === "interrupted")
    return waveResult(state, "cancelled", turnsUsed);
  if (waited === "limit") return infraWaitLimitResult(state, turnsUsed);
  state.drain =
    state.drain ??
    makeCause(
      "budget",
      `launch wall limit ${state.runtime.limits.launchWallMs}ms reached`,
    );
  return undefined;
}

/**
 * Drops a step-scoped retry fault once derive moved the task past that step
 * (terminal status or a pending signal routed to the stopped-task settler), so
 * stuck handling runs at once instead of waiting out the crashed step's pause.
 */
export function clearSupersededStepFaults(
  state: DispatchState,
  snapshot: State,
): void {
  for (const [slug, fault] of state.infra) {
    if (fault.step === undefined || !fault.retry) continue;
    const task = snapshot.tasks[slug];
    if (!task) continue;
    const terminal =
      task.status === "merged" ||
      task.status === "finished" ||
      task.status === "parked" ||
      task.status === "cancelled";
    const escalated =
      task.pendingSignal !== undefined &&
      task.phase === STOPPED_TASK_SETTLER_STEP &&
      fault.step !== STOPPED_TASK_SETTLER_STEP;
    if (terminal || escalated) {
      state.infra.delete(slug);
    }
  }
}

/** True for a step-scoped `infra:crash` fault eligible to wake and retry mid-wave. */
function isMidWaveCrashRetry(fault: InfraFault): boolean {
  if (!fault.retry || fault.due || fault.dueAt === undefined) return false;
  if (fault.step === undefined) return false;
  if (classifyInfraFault(fault.cause) === "outage") return false;
  const at = fault.cause.indexOf(":");
  const head = (at < 0 ? fault.cause : fault.cause.slice(0, at)).trim();
  return head === "crash";
}

function nextRetryBackoff(
  state: DispatchState,
): { fault: InfraFault; waitMs: number } | undefined {
  let chosen: { fault: InfraFault; dueAt: number } | undefined;
  for (const fault of state.infra.values()) {
    if (!isMidWaveCrashRetry(fault)) continue;
    const dueAt = fault.dueAt!;
    if (chosen === undefined || dueAt < chosen.dueAt) {
      chosen = { fault, dueAt };
    }
  }
  if (chosen === undefined) return undefined;
  return {
    fault: chosen.fault,
    waitMs: Math.max(0, chosen.dueAt - state.now()),
  };
}

/**
 * Releases step-scoped crash retries whose backoff already elapsed while other
 * work kept running. Only called when real timers drive dispatch (`opts.sleep`
 * unset), so injected sleep recorders still observe every pause; outage and
 * setup faults wait for wave end.
 */
export function releaseDueRetries(state: DispatchState): boolean {
  if (
    state.drain !== undefined ||
    state.opts.signals?.shouldStop() ||
    ownerOnlyFault(state.runtime) !== undefined
  ) {
    return false;
  }
  const now = state.now();
  let released = false;
  for (const fault of state.infra.values()) {
    if (!isMidWaveCrashRetry(fault)) continue;
    if (now < fault.dueAt!) continue;
    if (infraWaitRemainingMs(state.runtime) <= 0) continue;
    fault.due = true;
    fault.retries += 1;
    released = true;
  }
  return released;
}

/**
 * Races alongside running turns so a step-scoped crash retry becomes
 * dispatchable as soon as its growing pause elapses, without waiting for
 * unrelated work to drain to wave end. Outage and setup faults keep their
 * wave-end ordering. Aborting `signal` cancels the wait without charging the
 * launch's infra-wait budget or flipping `due`.
 */
export function waitForNextRetry(
  state: DispatchState,
  signal: AbortSignal,
): Promise<void> | undefined {
  if (
    state.drain !== undefined ||
    state.opts.signals?.shouldStop() ||
    ownerOnlyFault(state.runtime) !== undefined ||
    // An instant sleep recorder without a fake clock resolves before sibling
    // turns run; let waveEnd fire those recorded sleeps after siblings finish.
    (state.opts.sleep !== undefined && state.opts.now === undefined)
  ) {
    return undefined;
  }
  const next = nextRetryBackoff(state);
  if (next === undefined) return undefined;
  const remaining = infraWaitRemainingMs(state.runtime);
  if (remaining <= 0) return undefined;
  const waitMs = Math.min(next.waitMs, remaining);
  return state
    .sleep(waitMs, { signal })
    .then(() => {
      if (signal.aborted) return;
      chargeInfraWait(state.runtime, waitMs);
      if (waitMs < next.waitMs) return;
      if (!next.fault.due) {
        next.fault.due = true;
        next.fault.retries += 1;
      }
    })
    .catch((err: unknown) => {
      if (signal.aborted) return;
      throw err;
    });
}

export async function freshTurns(state: DispatchState): Promise<number> {
  return settledTurns(await state.runtime.store.listRecords(), state.iteration);
}
