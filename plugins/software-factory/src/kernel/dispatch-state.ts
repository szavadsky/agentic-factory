/**
 * The dispatch loop's mutable state helpers: the initial holds, the drain
 * arithmetic and the iteration's spend. The public shape lives in
 * `dispatch-types.ts`.
 */
import { makeCause } from "./cause.js";
import { releaseResolvedConcernHolds } from "./concern-hold-release.js";
import type { DispatchResult, DispatchState } from "./dispatch-types.js";
import { readHolds } from "./mailbox.js";
import type { PriceTable } from "./pricing.js";
import { compactSpend, pricedRecord } from "./pricing.js";
import { syncSeparateHolds } from "./separate-hold.js";
import type { Cause, StepRecord, TaskFile } from "./types.js";

/** The plan-check PM's unfixed findings, once, as the summary cause. */
export function planCheckCause(state: DispatchState): Cause | undefined {
  return state.planCheckFindings.length > 0
    ? makeCause(
        "boundary",
        `PM ladder routed to the architect: ${[...new Set(state.planCheckFindings)].join("; ")}`,
      )
    : undefined;
}

/** Agent turns charged to the iteration's turn count; boundary roles and infra stops are free. */
export function settledTurns(
  records: readonly StepRecord[],
  iteration: number,
): number {
  return records.filter(
    (r) =>
      r.iteration === iteration &&
      r.actor === "agent" &&
      r.endedAt &&
      r.slug !== undefined &&
      r.step !== "architect" &&
      r.step !== "pm" &&
      r.stop?.kind !== "infra",
  ).length;
}

export function iterationStart(
  records: StepRecord[],
  iteration: number,
): number {
  const times = records
    .filter((r) => r.iteration === iteration)
    .map((r) => Date.parse(r.startedAt))
    .filter((n) => Number.isFinite(n));
  return times.length > 0 ? Math.min(...times) : Date.now();
}

/**
 * Dollars this iteration has already spent: every settled agent record priced
 * through `pricedRecord`, the same call metrics and digest make, so a retried
 * or fallen-back turn counts each reported attempt exactly once. A turn whose
 * cost is unknown adds $0 — the brake treats it as free because it has nothing
 * better to go on, and the summary reports how many turns were blind. A
 * non-agent record's compaction spend (the abort-path `architect-compact`)
 * counts too.
 */
export function iterationSpend(
  records: StepRecord[],
  iteration: number,
  prices: PriceTable,
  priceIds?: Record<string, string>,
  effortLevels?: readonly string[],
): number {
  let usd = 0;
  for (const rec of records) {
    if (rec.iteration !== iteration || !rec.endedAt) continue;
    const cost =
      rec.actor === "agent"
        ? pricedRecord(rec, prices, priceIds, effortLevels).usage.costUsd
        : compactSpend(rec, prices, priceIds, effortLevels)?.cost;
    if (cost !== undefined) usd += cost;
  }
  return usd;
}

/** The initial holds; a read failure refuses the whole iteration. */
export async function readInitialHolds(
  state: DispatchState,
  tasks: TaskFile[],
  initialRecords: StepRecord[],
): Promise<DispatchResult | undefined> {
  try {
    await releaseResolvedConcernHolds(state.runtime, {
      records: initialRecords,
      tasks,
    });
    await syncSeparateHolds(state.runtime, {
      iteration: state.iteration,
      tasks,
      records: initialRecords,
    });
    state.holds = (
      await readHolds(state.runtime.store, {
        knownSlugs: tasks.map((task) => task.slug),
      })
    ).holds;
    return undefined;
  } catch (err) {
    // A hold file that cannot be read decides what may merge, so nothing is
    // dispatched this iteration; the launch surfaces the infra stop.
    return {
      reason: "infra",
      cause: makeCause("error", `steer holds: ${(err as Error).message}`),
      turns: settledTurns(initialRecords, state.iteration),
      taskTurnsStarted: 0,
      allReadyHeld: false,
    };
  }
}
