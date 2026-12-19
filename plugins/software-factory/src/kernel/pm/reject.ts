import { logger } from "../../core/logger.js";
import { errorMessage } from "../../core/text.js";
import { makeCause } from "../cause.js";
import type { ForwardedConcern } from "../context-pack/types.js";
import type { OpenDebt } from "../derive.js";
import { scriptMeta } from "../record.js";
import type { KernelRuntime } from "../types.js";
import { expireTurnHolds } from "./holds.js";
import { restoreTurn } from "./reconcile.js";
import type { PmTurnSetup, TurnSnapshot } from "./types.js";

/**
 * The failed-turn record every PM route writes after its rollback: the
 * record names the rule findings and the files the rollback restored, so
 * the next rung corrects the edit instead of repeating it.
 */
export async function recordPmRejection(
  runtime: KernelRuntime,
  iteration: number,
  round: number,
  reasons: string[],
  snapshot: TurnSnapshot,
  architect?: string,
): Promise<string[]> {
  const restored = await restoreTurn(runtime, snapshot);
  const files = [
    ...restored.plans,
    ...restored.tasks.map((slug) => `tasks/${slug}.md`),
  ].sort();
  const detail = [
    ...reasons,
    ...(files.length > 0 ? [`restored: ${files.join(", ")}`] : []),
  ];
  await runtime.store.appendRecord(
    scriptMeta(iteration, "pm-validate", {
      round,
      ...(architect ? { architect } : {}),
    }),
    { ok: false, cause: makeCause("invalid-outcome", detail.join("; ")) },
  );
  return detail;
}

/**
 * Runs a rung's work; on error, when no route was accepted, runs the
 * rollback and then rethrows the original error.
 */
async function attemptRung<T>(
  accepted: () => boolean,
  rollback: (error: unknown) => Promise<void>,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (!accepted()) await rollback(err);
    throw err;
  }
}

/** Mutable ladder state shared between the stall turn and its attempt wrapper. */
interface StallGuard {
  accepted: boolean;
  round: number;
}

/**
 * Builds the attempt wrapper for a stall rung: while no route has been
 * accepted, an interrupted rung rolls back (logging any rollback failure);
 * once accepted, the rung's writes stand.
 */
export function stallAttempt(
  runtime: KernelRuntime,
  opts: { iteration: number; slugs: string[] },
  setup: PmTurnSetup,
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[],
  judgedAtStart: ReadonlySet<string>,
  guard: StallGuard,
  steerHoldIds?: () => readonly string[],
): <T>(work: () => Promise<T>) => Promise<T> {
  return <T>(work: () => Promise<T>): Promise<T> =>
    attemptRung(
      () => guard.accepted,
      (error) =>
        rollbackInterruptedRung(
          runtime,
          opts,
          guard.round,
          setup,
          concerns,
          debts,
          judgedAtStart,
          error,
          steerHoldIds?.() ?? [],
        ).catch((rollbackErr) => {
          logger.error(
            `stall PM interrupted rollback failed: ${errorMessage(rollbackErr)}`,
          );
        }),
      work,
    );
}

/**
 * Rolls back an interrupted rung; this turn's holds expire without touching
 * holds owned before the turn, and the rejection records the interruption.
 */
async function rollbackInterruptedRung(
  runtime: KernelRuntime,
  opts: { iteration: number; slugs: string[] },
  round: number,
  setup: PmTurnSetup,
  concerns: readonly ForwardedConcern[],
  debts: readonly OpenDebt[],
  judgedAtStart: ReadonlySet<string>,
  error: unknown,
  extraHoldIds: readonly string[] = [],
): Promise<void> {
  const message = errorMessage(error);
  logger.error(`stall PM rung interrupted: ${message}`);
  await expireTurnHolds(
    runtime,
    [
      ...concerns.map((concern) => concern.id),
      ...debts.flatMap((debt) => (debt.id ? [debt.id] : [])),
      ...extraHoldIds,
    ],
    judgedAtStart,
  );
  await recordPmRejection(
    runtime,
    opts.iteration,
    round,
    [`interrupted: ${message}`],
    setup.snapshot,
  );
}
