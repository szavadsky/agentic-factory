/** Public shapes for resolving and reporting the rotation dimension table. */

import type {
  RotationDimension,
  RotationDimensionValue,
  RotationHold,
  RotationLayer,
  RotationPolicy,
} from "./config/rotation-policy-types.js";
import type { PriceSource } from "./openrouter.js";

export interface RotationDimensionState {
  id: string;
  slug: string;
  layer: RotationLayer;
  location: string;
  hold: RotationHold;
  values: string[];
  current: string;
  /** Kernel rotation source or read-only runtime note when applicable. */
  detail?: string;
  /** Quota pools exhausted now, set only on a resolved quota dimension. */
  exhaustedPools?: string[];
  note?: string;
}

export interface RotationListReport {
  policyPath: string;
  runConfigPath: string;
  repoRoot: string;
  dimensions: RotationDimensionState[];
}

export interface RotationListOptions {
  policyPath: string;
  runConfigPath: string;
  repo?: string;
  now?: () => number;
}

/** The last journal rotation entry's fields that choose the next change. */
export interface RotationJournalTail {
  launch?: string;
  /** Dimension id the launch changed; `null` when it changed none. */
  changed: string | null;
}

export interface RotationProposeOptions extends RotationListOptions {
  journalPath: string;
}

/** One dimension's next value: the single change of the next launch. */
export interface RotationProposal {
  dimensionId: string;
  layer: RotationLayer;
  from: string;
  to: string;
}

export interface RotationRenderOptions extends RotationProposeOptions {
  outPath: string;
  /** Price cache and fetcher for the model coverage check. */
  priceSource?: PriceSource;
  /** Probes the staged rendered config before it is written; a refusal writes nothing. */
  probe?: (stagedPath: string) => Promise<void>;
}

export interface RotationRenderResult {
  proposal: RotationProposal;
  outPath: string;
  /** The `extends` path the child names, as written. */
  base: string;
}

/** A proposal with the policy facts render needs to build the target. */
export interface RotationSelection {
  proposal: RotationProposal;
  dimension: RotationDimension;
  value: RotationDimensionValue;
  policy: RotationPolicy;
  report: RotationListReport;
}

/** Per-launch economic and quality yardsticks recorded in the rotation journal. */
export interface RotationYardsticks {
  mergedTasks: number;
  relCostPerMerged: number | null;
  tokensPerMerged: number | null;
  wallSecPerMerged: number | null;
  wastedTurnShare: number;
}

/** One fenced `rotation` journal entry recording a launch's config values and yardsticks. */
export interface RotationEntry {
  launch: string;
  runConfig: string;
  repo: string;
  changed: string | null;
  values: Record<string, string>;
  yardsticks: RotationYardsticks;
}

export interface LaunchWindow {
  logPath: string;
  firstMs: number;
  lastMs: number;
}

export interface RotationRecordOptions {
  policyPath: string;
  repo: string;
  goal: string;
  launch: string;
  journalPath: string;
  runConfigPath?: string;
  now?: () => number;
}

export interface RotationRecordResult {
  entry: RotationEntry;
  previous?: RotationEntry;
  journalPath: string;
}

export interface MultirepoFixtureReport {
  dir: string;
  /** What this run wrote or moved, one line each; empty when nothing changed. */
  changes: string[];
}

/** What a rotation writer must clear: a live run lock and a worktree output. */
export interface RotationWriteGuard {
  repo: string;
  /** The goal whose lock guards the write; omitted scans every goal lock. */
  goal?: string;
  runConfigPath?: string;
  /** The file the write would create; omitted skips the worktree check. */
  outPath?: string;
}
