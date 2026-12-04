/** Goal-wide totals over every iteration the records name; status and stats share it. */

import type { PriceTable } from "../pricing.js";
import type { StepRecord, TaskFile } from "../types.js";
import { totalsOf } from "./accumulate.js";
import { iterationMetrics } from "./iteration.js";
import type { MetricsTotals } from "./types.js";

/** Folds one goal's records into its totals; no state file is read. */
export function goalTotals(
  records: readonly StepRecord[],
  roleByStep: Record<string, string>,
  prices: PriceTable,
  priceIds?: Record<string, string>,
  effortLevels?: readonly string[],
  tasks?: readonly TaskFile[],
): MetricsTotals {
  const numbers = [...new Set(records.map((record) => record.iteration))]
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  return totalsOf(
    numbers.map((n) =>
      iterationMetrics(
        n,
        "in-progress",
        [...records],
        roleByStep,
        0,
        prices,
        priceIds,
        effortLevels,
        tasks,
      ),
    ),
  );
}
