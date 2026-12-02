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
