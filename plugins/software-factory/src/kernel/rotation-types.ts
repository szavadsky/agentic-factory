/** Public shapes for resolving and reporting the rotation dimension table. */

import type {
  RotationHold,
  RotationLayer,
} from "./config/rotation-policy-types.js";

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
