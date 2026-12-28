/** Shapes shared by PM per-item rejection attribution and settlement. */

import type { Outcome, PmItemDecision } from "../types.js";

export interface PendingItemReject {
  items: PmItemDecision[];
  dependentKeys: Set<string>;
  /** Snapshot text of each rejected slug after rollback (undefined if removed). */
  revertedTexts: Map<string, string | undefined>;
}

export interface ItemRejectionPartition {
  unattributable: string[];
  rejectedSlugs: string[];
  findingsBySlug: Map<string, string[]>;
  kept: Map<string, string>;
  dependentKeys: Set<string>;
}

export type DeriveItemStepResult =
  | { kind: "not-handled" }
  | { kind: "retry"; pending: PendingItemReject; failure: string[] }
  | { kind: "accept"; outcome: Outcome };
