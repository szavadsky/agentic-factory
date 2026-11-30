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

/** The stop the kernel reports when the turn's wall bound fires. */
export function wallTimeoutStop(wallMs: number): Stop {
  return {
    kind: "infra",
    cause: "timeout",
    details: `wall clock ${wallMs}ms exceeded`,
  };
}

/**
 * Runs one harness turn under the request's wall bound. When the bound fires
 * the harness child is aborted so it cannot write past the bound, and the race
 * resolves with the synthesized timeout carrying any usage and attempts
 * streamed before it. A caller's `signal` aborts the same way and resolves
 * `cancelled`. A turn that resolves first is never aborted.
 */
export async function turnWithTimeout(
  harness: Harness,
  request: TurnRequest,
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;
  const endedEarly = new Promise<TurnResult>((resolve) => {
    const end = (stop: Stop): void => {
      settled = true;
      controller.abort();
      const usage = activeUsage ?? zeroUsage();
      const attempts = [...streamedAttempts];
      if (activeUsage !== undefined && reportsUsage(activeUsage)) {
        attempts.push({ model: activeModel, stop, usage });
      }
      resolve({
        stop,
        text: "",
        usage,
        session: request.session,
        model: activeModel,
        attempts,
      });
    };
    timer = setTimeout(() => end(wallTimeoutStop(wallMs)), wallMs);
    const caller = request.signal;
    if (caller === undefined) return;
    onCallerAbort = () => end({ kind: "cancelled" });
    if (caller.aborted) onCallerAbort();
    else caller.addEventListener("abort", onCallerAbort, { once: true });
  });
  try {
    return await Promise.race([harness.turn(req), endedEarly]);
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
    if (onCallerAbort)
      request.signal?.removeEventListener("abort", onCallerAbort);
  }
}
