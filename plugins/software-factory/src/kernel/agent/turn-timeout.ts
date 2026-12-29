/** The kernel-owned wall bound around one harness turn. */

import {
  timeoutTierDetails,
  type Harness,
  type Stop,
  type TimeoutTier,
  type TurnAttempt,
  type TurnRequest,
  type TurnResult,
  type Usage,
} from "../../harness/types.js";
import { armRunDeadline, startRunWaitMeter } from "../../core/run-budget.js";
import { DEFAULT_SILENCE_PROBE } from "../../harness/silence-probe.js";
import { reportsUsage, zeroUsage } from "../../harness/usage.js";
import type { SleepFn } from "../dispatch-types.js";
import { TIMEOUT_SETTLE_GRACE_MS } from "../flow-timeouts.js";
import { defaultSleep } from "../sleep.js";

/** The stop the kernel reports when a tier's bound fires, naming the tier. */
export function tierTimeoutStop(tier: TimeoutTier, ms: number): Stop {
  return {
    kind: "infra",
    cause: "timeout",
    details: timeoutTierDetails(tier, ms),
  };
}

/** The stop the kernel reports when the live-settle grace expires first. */
export function liveSettleTimeoutStop(graceMs: number): Stop {
  return {
    kind: "infra",
    cause: "timeout",
    details: `harness live-settle grace ${graceMs}ms exceeded`,
  };
}

function wallTimeoutStop(
  abortMs: number,
  lastNote: string | undefined,
  capped: boolean,
  declaredBoundMs: number | undefined,
): Stop {
  const base = timeoutTierDetails("abort", abortMs);
  const suffix: string[] = [];
  if (lastNote) suffix.push(`probe: ${lastNote}`);
  if (declaredBoundMs !== undefined) {
    suffix.push(`declared wait bound ${declaredBoundMs}ms`);
  } else if (capped) {
    suffix.push(`wall capped at ${2 * abortMs}ms`);
  }
  if (suffix.length === 0) {
    return { kind: "infra", cause: "timeout", details: base };
  }
  return {
    kind: "infra",
    cause: "timeout",
    details: `${base} (${suffix.join("; ")})`,
  };
}

/**
 * Runs one harness turn under the request's abort bound. When the bound fires
 * the harness child is aborted so it cannot write past the bound, and the race
 * resolves with the synthesized timeout carrying any usage and attempts
 * streamed before it. A caller's `signal` aborts the same way and resolves
 * `cancelled`. A turn that resolves first is never aborted. The synthesized
 * result waits a bounded grace for the orphaned harness turn to settle, so
 * its seam reap finishes before any settle hook runs. The synthesized result
 * carries the request's session only when the orphan settled within the
 * grace; an unsettled orphan drops the session, sets `orphanSettled: false`
 * and stamps the timeout details, so the next leg starts fresh instead of
 * resuming a session a still-running orphan may write through.
 *
 * The wall follows the adapter's reported abort deadline (the `onDeadline`
 * upcall): each report re-arms the wall to the reported deadline plus the
 * settle grace so the adapter's precise stop wins the race,
 * hard-capped at 2 x abortMs of active run time. Reports with a declared
 * wait allowance (`declaredWait`) may extend past that cap to the declared
 * wait bound. The wall never shortens; late reports after the turn ended are
 * ignored. The synthesized stop names the abort tier, the last probe note,
 * and the declared wait bound or the cap when it cut the wall.
 */
export async function turnWithTimeout(
  harness: Harness,
  request: TurnRequest,
  opts: { graceMs?: number; sleep?: SleepFn } = {},
): Promise<TurnResult> {
  const abortMs = request.timeouts.abortMs;
  const graceMs = opts.graceMs ?? TIMEOUT_SETTLE_GRACE_MS;
  const meter = startRunWaitMeter(request.waitsPath);
  const capActiveMs = abortMs > 0 ? 2 * abortMs : Number.POSITIVE_INFINITY;
  let wallLimitActiveMs = abortMs > 0 ? abortMs : Number.POSITIVE_INFINITY;
  let cancelWall: (() => void) | undefined;
  let lastNote: string | undefined;
  let capped = false;
  let declaredBoundMs: number | undefined;
  const controller = new AbortController();
  let settled = false;
  const streamedAttempts: TurnAttempt[] = [];
  let activeUsage: Usage | undefined;
  let activeModel = request.model;
  let onCallerAbort: (() => void) | undefined;
  let ended = false;
  let end: (stop: Stop) => void = () => {};
  const armWall = (): void => {
    cancelWall?.();
    if (Number.isFinite(wallLimitActiveMs)) {
      cancelWall = armRunDeadline(meter, wallLimitActiveMs, () =>
        end(wallTimeoutStop(abortMs, lastNote, capped, declaredBoundMs)),
      );
    }
  };
  const req: TurnRequest = {
    ...request,
    silenceProbe: request.silenceProbe ?? DEFAULT_SILENCE_PROBE,
    signal: controller.signal,
    onUsage: (usage, model) => {
      if (settled) return;
      activeUsage = usage;
      if (model) activeModel = model;
      request.onUsage?.(usage, model);
    },
    onAttempt: (attempt) => {
      if (settled) return;
      streamedAttempts.push(attempt);
      activeUsage = undefined;
      activeModel = request.model;
      request.onAttempt?.(attempt);
    },
    onDeadline: (event) => {
      if (settled || ended) return;
      if (abortMs <= 0) return;
      if (event.note !== undefined) lastNote = event.note;
      const active = meter.activeMs();
      const now = Date.now();
      const offset = event.deadlineMs + graceMs - now;
      if (!Number.isFinite(offset)) {
        request.onDeadline?.(event);
        return;
      }
      let next = active + Math.max(0, offset);
      const declared = event.declaredWait === true;
      const clamped = !declared && next > capActiveMs;
      if (clamped) next = capActiveMs;
      request.onDeadline?.(event);
      if (next <= wallLimitActiveMs) return;
      wallLimitActiveMs = next;
      if (declared) {
        declaredBoundMs = Math.round(
          active + Math.max(0, event.deadlineMs - now),
        );
        capped = false;
      } else {
        declaredBoundMs = undefined;
        if (clamped) capped = true;
      }
      armWall();
    },
  };
  const harnessTurn = harness.turn(req);
  const endedEarly = new Promise<TurnResult>((resolve) => {
    end = (stop: Stop): void => {
      if (ended) return;
      ended = true;
      settled = true;
      controller.abort();
      const usage = activeUsage ?? zeroUsage();
      const attempts = [...streamedAttempts];
      if (activeUsage !== undefined && reportsUsage(activeUsage)) {
        attempts.push({ model: activeModel, stop, usage });
      }
      const result: TurnResult = {
        stop,
        text: "",
        usage,
        session: request.session,
        model: activeModel,
        attempts,
      };
      // Let the orphaned turn reap its seam before the settle hook runs; a
      // hung orphan must not hang the launch past the grace.
      void (async () => {
        const orphanSettled = await settleOrphanWithinGrace(
          harnessTurn,
          graceMs,
          opts.sleep ?? defaultSleep,
        );
        result.orphanSettled = orphanSettled;
        if (!orphanSettled) {
          result.session = undefined;
          if (
            result.stop.kind === "infra" &&
            result.stop.cause === "timeout" &&
            result.stop.details
          ) {
            result.stop = {
              ...result.stop,
              details: `${result.stop.details} (orphan unsettled after ${graceMs}ms grace; session dropped)`,
            };
          }
        }
        resolve(result);
      })();
    };
    if (abortMs > 0) armWall();
    const caller = request.signal;
    if (caller === undefined) return;
    onCallerAbort = () => end({ kind: "cancelled" });
    if (caller.aborted) onCallerAbort();
    else caller.addEventListener("abort", onCallerAbort, { once: true });
  });
  // Once the wall bound or a caller abort fires, the harness's own late
  // result is dropped for the synthesized one.
  const settledTurn = harnessTurn.then((result) =>
    ended ? endedEarly : result,
  );
  try {
    return await Promise.race([settledTurn, endedEarly]);
  } finally {
    settled = true;
    if (cancelWall) cancelWall();
    if (onCallerAbort)
      request.signal?.removeEventListener("abort", onCallerAbort);
  }
}

/**
 * Races the orphaned harness turn against the settle grace; true when it
 * settled first. The grace sleep is aborted once the race decides either way.
 */
async function settleOrphanWithinGrace(
  harnessTurn: Promise<TurnResult>,
  graceMs: number,
  sleep: SleepFn,
): Promise<boolean> {
  const loser = new AbortController();
  try {
    const winner = await Promise.race([
      Promise.allSettled([harnessTurn]).then(() => "settled" as const),
      sleep(graceMs, { signal: loser.signal }).then(() => "grace" as const),
    ]);
    return winner === "settled";
  } finally {
    loser.abort();
  }
}
