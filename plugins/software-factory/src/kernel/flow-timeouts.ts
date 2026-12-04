/**
 * The turn's wall-clock account: a harness turn that outlives the wall bound
 * keeps running after the agent's race synthesizes its timeout result, so the
 * tracker sees the orphan and waits a bounded grace for it before a reset.
 */
import type { Harness, TurnRequest, TurnResult } from "../harness/types.js";
import type { TimeoutTracker } from "./flow-types.js";
import type { SleepFn } from "./dispatch-types.js";
import { defaultSleep } from "./sleep.js";

/**
 * Bound on settling orphaned turns after the wall bound fired: the agent
 * already aborted the harness child, so a cooperative orphan is gone long
 * before this; a hung one must not hang the launch. A constant, not a knob.
 */
export const TIMEOUT_SETTLE_GRACE_MS = 5_000;

/** Wraps every tier harness with one shared orphan account for the turn. */
export function trackHarnessTimeouts(
  inners: readonly Harness[],
  opts: { graceMs?: number; sleep?: SleepFn } = {},
): TimeoutTracker {
  const graceMs = opts.graceMs ?? TIMEOUT_SETTLE_GRACE_MS;
  const sleep = opts.sleep ?? defaultSleep;
  let sawTimeout = false;
  let pending = 0;
  const orphans = new Set<Promise<TurnResult>>();
  // One shared settle-grace deadline per orphan: `turnWithTimeout` starts
  // the grace when the wall bound or a caller abort fires the request
  // signal, so a later `waitSettled` resumes that same deadline instead of
  // waiting a second grace on the already-waited orphan.
  const graceDeadlines = new Map<Promise<TurnResult>, number>();
  const wrap = (inner: Harness): Harness => ({
    id: inner.id,
    caps: (model) => inner.caps(model),
    turn: (req: TurnRequest): Promise<TurnResult> => {
      const wallMs = req.timeouts.wallMs;
      const start = Date.now();
      pending += 1;
      let tracked: Promise<TurnResult>;
      let onAbort: (() => void) | undefined;
      const settleOne = (): void => {
        pending -= 1;
        orphans.delete(tracked);
        graceDeadlines.delete(tracked);
        if (onAbort) req.signal?.removeEventListener("abort", onAbort);
        if (wallMs > 0 && Date.now() - start >= wallMs) sawTimeout = true;
      };
      try {
        tracked = inner.turn(req).then(
          (result) => {
            settleOne();
            return result;
          },
          (err: unknown) => {
            settleOne();
            throw err;
          },
        );
      } catch (err) {
        pending -= 1;
        throw err;
      }
      orphans.add(tracked);
      const signal = req.signal;
      if (signal) {
        onAbort = (): void => {
          graceDeadlines.set(tracked, Date.now() + graceMs);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      return tracked;
    },
    ...(inner.compact ? { compact: (ref) => inner.compact!(ref) } : {}),
  });
  return {
    harnesses: inners.map(wrap),
    timedOut: () => sawTimeout || pending > 0,
    waitSettled: async () => {
      const pendingTurns = [...orphans];
      if (pendingTurns.length === 0) return;
      // Orphans whose grace already ran out are abandoned without a second
      // wait; orphans with no signal keep the full grace from this call.
      const now = Date.now();
      const remainingMs = Math.max(
        0,
        Math.max(
          ...pendingTurns.map(
            (orphan) => graceDeadlines.get(orphan) ?? now + graceMs,
          ),
        ) - now,
      );
      if (remainingMs <= 0) return;
      const loser = new AbortController();
      try {
        await Promise.race([
          Promise.allSettled(pendingTurns),
          sleep(remainingMs, { signal: loser.signal }),
        ]);
      } finally {
        loser.abort();
      }
    },
  };
}
