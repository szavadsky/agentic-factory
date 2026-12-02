/** Shapes of the run-config model price coverage check. */

import type { PriceSource } from "./openrouter.js";

export interface ModelCoverageOptions {
  /** Price cache and fetcher; defaults to the shared cache plus network. */
  priceSource?: PriceSource;
  /** Reads the cache only; an empty cache skips the check with a warning. */
  offline?: boolean;
}

export interface ModelCoverage {
  findings: string[];
  warnings: string[];
}
