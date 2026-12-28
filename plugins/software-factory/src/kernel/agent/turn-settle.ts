/** Waiting out a harness child that outlives the stop it reported. */

import { setTimeout as sleep } from "node:timers/promises";
import { reapSeamStrays } from "../../core/seam-processes.js";
import { HARNESS_LIVE_SETTLE_GRACE_MS } from "../../harness/exit.js";
import type { Harness } from "../../harness/types.js";
import type { OutcomeSource } from "../outcome.js";
import { OUTCOME_SETTLE_MS } from "./chain.js";
import { liveSettleTimeoutStop, tierTimeoutStop } from "./turn-timeout.js";
import type { AgentTurnState } from "./types.js";

/** How the live-process wait before a read ended. */
type LiveSettle =
  | { status: "delivered"; delivered: OutcomeSource }
  | { status: "waited" | "dead" | "expired" };

/**
 * Waits out a child that outlives the stop it reported, bounded by the yield
 * grace from the turn's return (never past the abort bound's remaining active time). The outcome path is
 * probed between bounded waits, so a late write ends the wait without the
 * child exiting and is never lost at the bound. A harness that cannot report
 * liveness is never waited for; a dead one keeps the fixed settle read that
 * already covered it. On expiry the remaining group is reaped so a yielded-
 * but-alive harness (FI-108) cannot hold its record until the wall bound or
 * leak children (FI-104 factory side).
 */
export async function settleLiveProcess(
  state: AgentTurnState,
  readLive: () => OutcomeSource | null,
): Promise<LiveSettle> {
  const harness = state.spec.target.tiers[state.tierIndex]?.harness;
  if (harness?.isLive === undefined) return { status: "dead" };
  if (!(await harness.isLive(state.session))) return { status: "dead" };
  const abortMs = state.timeouts.abortMs;
  if (abortMs <= 0) return { status: "dead" };
  const startedMs = new Date(state.started.meta.startedAt).getTime();
  const activeMs = (): number =>
    state.activeRun
      ? state.activeRun.activeMs()
      : Math.max(0, Date.now() - startedMs);
  // The grace runs from the yield (now), not the turn start: a harness that
  // yielded and never exits ends its record within grace, not the wall.
  const graceDeadline = Date.now() + HARNESS_LIVE_SETTLE_GRACE_MS;
  for (;;) {
    const abortRemainingMs = abortMs - activeMs();
    const graceRemainingMs = graceDeadline - Date.now();
    if (abortRemainingMs <= 0 || graceRemainingMs <= 0) {
      const delivered = readLive();
      if (delivered !== null) return { status: "delivered", delivered };
      // The deadline that expired decides the stop: the grace names itself
      // instead of masquerading as the abort bound.
      state.stop =
        abortRemainingMs <= 0
          ? tierTimeoutStop("abort", abortMs)
          : liveSettleTimeoutStop(HARNESS_LIVE_SETTLE_GRACE_MS);
      await reapSeamStrays();
      return { status: "expired" };
    }
    const exited = await waitUntilExit(
      harness,
      state.session,
      Math.min(OUTCOME_SETTLE_MS, abortRemainingMs, graceRemainingMs),
      state.spec.sleep,
    );
    const delivered = readLive();
    if (delivered !== null) return { status: "delivered", delivered };
    if (exited) return { status: "waited" };
  }
}

/**
 * Resolves true once the harness child has exited, false when this wait's bound
 * ran out first. A harness with `waitExit` races it against the bound; one with
 * only `isLive` polls that probe, and every path rechecks liveness so a
 * `waitExit` that returned early cannot be trusted. The bound is a slice of the
 * turn's remaining active bound so the caller can probe the outcome path in between.
 */
async function waitUntilExit(
  harness: Harness,
  session: AgentTurnState["session"],
  remainingMs: number,
  sleepFn?: (ms: number) => Promise<void>,
): Promise<boolean> {
  if (harness.waitExit) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), remainingMs);
    });
    try {
      await Promise.race([
        harness.waitExit(session, remainingMs).then(() => true),
        expired,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } else {
    const deadline = Date.now() + remainingMs;
    while (harness.isLive !== undefined && (await harness.isLive(session))) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await (sleepFn ?? sleep)(Math.min(OUTCOME_SETTLE_MS, left));
    }
  }
  return harness.isLive === undefined || !(await harness.isLive(session));
}
