/** Dogfeeding rotation policy shapes: dimensions, values, holds and relative alias weights. */

export type RotationLayer = "run" | "process" | "repo" | "launch";

export type RotationHold =
  | "rotate"
  | "while-pool-exhausted"
  | "on-evidence"
  | "fixed"
  | "kernel"
  | "unconfigurable";

export interface RotationDimensionValue {
  name: string;
  /** Partial run config deep-merged when this value is selected (`run` layer). */
  fragment?: Record<string, unknown>;
  /** Repository root target when this value is selected (`launch` layer). */
  target?: string;
}

/**
 * For a `while-pool-exhausted` run dimension, `values[0]` is the normal value
 * and the revert target: its fragment must set every key path another value's
 * fragment sets, and a revert is proposed when no pool is exhausted and the
 * run config matches the exhausted value's fragment.
 */
export interface RotationDimension {
  id: string;
  slug: string;
  layer: RotationLayer;
  location: string;
  values: RotationDimensionValue[];
  hold: RotationHold;
  note?: string;
}

export interface RotationPolicy {
  dimensions: RotationDimension[];
  order: string[];
  relativeCost: Record<string, number>;
}
