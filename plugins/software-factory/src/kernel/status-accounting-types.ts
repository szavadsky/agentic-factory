/** The inputs a status accounting folds records under. */

import type { PriceTable } from "./pricing.js";

export interface StatusAccountingInput {
  /** Absent means the records' own harness figures only. */
  prices?: PriceTable;
  /** Harness model id -> OpenRouter model id, from the run config. */
  priceIds?: Record<string, string>;
  /** Effort levels the run aliases name, for stripping an adapter-kept suffix. */
  effortLevels?: readonly string[];
  /** Step id -> role; the process flows supply it. */
  roleByStep?: Record<string, string>;
}
