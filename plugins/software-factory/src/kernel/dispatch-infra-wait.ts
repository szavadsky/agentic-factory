/**
 * The wave-end infra wait: the transient backoff, the wait-and-retry pause
 * and the infra stop. The fault classifier lives in `fault-class.ts`; this
 * module is the wave-end policy that applies it.
 */
import { makeCause } from "./cause.js";
import { drainsOf, settledTurns } from "./dispatch-state.js";
import type { DispatchResult, DispatchState } from "./dispatch-types.js";
import { hasOutageFault, retryableInfraFaults } from "./fault-class.js";
import { faultRetryDelayMs } from "./fault-policy.js";
import {
  infraWaitLimitDetail,
  stopFileCause,
  waitForInfraRetry,
  waitInfraBackoff,
} from "./launch-bounds.js";
import { ownerOnlyFault } from "./owner-only-faults.js";

/** One wave result: the reason and turns, plus the epic drains when any. */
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
    ...(state.epicDrains.size > 0 ? { drainedEpics: drainsOf(state) } : {}),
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

export async function freshTurns(state: DispatchState): Promise<number> {
  return settledTurns(await state.runtime.store.listRecords(), state.iteration);
}
