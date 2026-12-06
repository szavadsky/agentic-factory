/** The kernel-owned wall bound around one harness turn. */

import type {
  Harness,
  Stop,
  TurnAttempt,
  TurnRequest,
  TurnResult,
  Usage,
} from "../../harness/types.js";
import { reportsUsage, zeroUsage } from "../../harness/usage.js";
import type { SleepFn } from "../dispatch-types.js";
import { TIMEOUT_SETTLE_GRACE_MS } from "../flow-timeouts.js";
import { defaultSleep } from "../sleep.js";

/** The stop the kernel reports when the turn's wall bound fires. */
export function wallTimeoutStop(wallMs: number): Stop {
  return {
    kind: "infra",
    cause: "timeout",
    details: `wall clock ${wallMs}ms exceeded`,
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

/**
 * Runs one harness turn under the request's wall bound. When the bound fires
 * the harness child is aborted so it cannot write past the bound, and the race
 * resolves with the synthesized timeout carrying any usage and attempts
 * streamed before it. A caller's `signal` aborts the same way and resolves
 * `cancelled`. A turn that resolves first is never aborted. The synthesized
 * result waits a bounded grace for the orphaned harness turn to settle, so
 * its seam reap finishes before any settle hook runs.
 */
export async function turnWithTimeout(
  harness: Harness,
  request: TurnRequest,
  opts: { graceMs?: number; sleep?: SleepFn } = {},
): Promise<TurnResult> {
  const wallMs = request.timeouts.wallMs;
  const controller = new AbortController();
  let settled = false;
  const streamedAttempts: TurnAttempt[] = [];
  let activeUsage: Usage | undefined;
  let activeModel = request.model;
  const req: TurnRequest = {
    ...request,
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
  };
  const harnessTurn = harness.turn(req);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;
  let ended = false;
  const endedEarly = new Promise<TurnResult>((resolve) => {
    const end = (stop: Stop): void => {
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
        const loser = new AbortController();
        try {
          await Promise.race([
            Promise.allSettled([harnessTurn]),
            (opts.sleep ?? defaultSleep)(
              opts.graceMs ?? TIMEOUT_SETTLE_GRACE_MS,
              {
                signal: loser.signal,
              },
            ),
          ]);
        } finally {
          loser.abort();
        }
        resolve(result);
      })();
    };
    timer = setTimeout(() => end(wallTimeoutStop(wallMs)), wallMs);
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
    if (timer) clearTimeout(timer);
    if (onCallerAbort)
      request.signal?.removeEventListener("abort", onCallerAbort);
  }
}
