/** Per-goal stats: spend, tokens, turns and waste derived from records. */

import type { PriceSource } from "./openrouter.js";
import type { PriceTable } from "./pricing.js";
import type {
  ArtifactStore,
  FlowDefinition,
  GoalStatus,
  State,
  StepRecord,
  TaskFile,
} from "./types.js";
import type { WasteCounts } from "./waste-types.js";

/** The spend columns a stats row reports; null means no figure was reported. */
export interface GoalStatsCost {
  harnessCostUsd: number | null;
  listCostUsd: number | null;
  unpricedTurns: number;
}

/** Wasted turns with their reasons; the counts sum to `turns`. */
export interface GoalStatsWaste {
  turns: number;
  counts: WasteCounts;
}

/** One goal's row: what `factory stats` prints. */
export interface GoalStats {
  goal: string;
  status: GoalStatus;
  iteration: number;
  turns: number;
  tokens: number;
  cost: GoalStatsCost;
  waste: GoalStatsWaste;
}

/** Everything building one row needs from derived state and priced records. */
export interface GoalStatsInput {
  goal: string;
  state: State;
  records: readonly StepRecord[];
  tasks?: readonly TaskFile[];
  roleByStep: Record<string, string>;
  prices: PriceTable;
  priceIds?: Record<string, string>;
  /** Effort levels the run aliases name, for stripping an adapter-kept suffix. */
  effortLevels?: readonly string[];
}

/** A goal's store plus the flow lookup and prices a row needs. */
export interface GoalStatsSource {
  store: ArtifactStore;
  flows: Record<string, FlowDefinition>;
  priceIds?: Record<string, string>;
  /** Effort levels the run aliases name, for stripping an adapter-kept suffix. */
  effortLevels?: readonly string[];
  priceSource?: PriceSource;
  /** A table loaded once for every goal; absent loads the source's cache. */
  prices?: PriceTable;
}
