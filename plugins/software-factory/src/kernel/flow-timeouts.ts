/**
 * The turn's wall-clock account: a harness turn that outlives the wall bound
 * keeps running after the agent's race synthesizes its timeout result, so the
 * tracker sees the orphan and waits a bounded grace for it before a reset.
 */
import { hostOs } from "../core/os/index.js";
import { startRunWaitMeter } from "../core/run-budget.js";
import { HARNESS_CANCEL_GRACE_MS } from "../harness/exit.js";
import type { Harness, TurnRequest, TurnResult } from "../harness/types.js";
import type { StepRun, TimeoutTracker } from "./flow-types.js";
import { resolveTurnTimeouts } from "./types/flow.js";
import type { SleepFn } from "./dispatch-types.js";
import { defaultSleep } from "./sleep.js";

/**
 * Bound on settling orphaned turns after the wall bound fired: the agent
 * already aborted the harness child, so a cooperative orphan is gone long
 * before this; a hung one must not hang the launch. A constant, not a knob.
 * On Windows the adapter first asks the harness to cancel, which takes its own
 * bound; without it here a slow cancel would drop the session it protects.
 */
export const TIMEOUT_SETTLE_GRACE_MS =
  5_000 + (hostOs().platform === "windows" ? HARNESS_CANCEL_GRACE_MS : 0);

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
      const abortMs = req.timeouts.abortMs;
      const meter = startRunWaitMeter(req.waitsPath);
      pending += 1;
      let tracked: Promise<TurnResult>;
      let onAbort: (() => void) | undefined;
      const settleOne = (): void => {
        pending -= 1;
        orphans.delete(tracked);
        graceDeadlines.delete(tracked);
        if (onAbort) req.signal?.removeEventListener("abort", onAbort);
        if (abortMs > 0 && meter.activeMs() >= abortMs) sawTimeout = true;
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

/**
 * One step's effective tier bounds: defaults, the step's own bounds, the
 * alias partial, then the run's, each layer winning per tier. turnMinutes bounds
 * the abort tier, the run's still capping the task's.
 */
export function turnTimeouts(run: StepRun): NonNullable<StepRun["timeouts"]> {
  const aliasTimeouts = run.target?.alias
    ? run.runtime.configs.run.aliases[run.target.alias]?.timeouts
    : undefined;
  const capMinutes = Math.min(
    run.task.turnMinutes ?? Infinity,
    run.runtime.limits.turnMinutes ?? Infinity,
  );
  return resolveTurnTimeouts(
    [
      run.step.timeouts,
      aliasTimeouts ?? run.target?.timeouts,
      run.runtime.limits.timeouts,
    ],
    capMinutes,
  );
}
