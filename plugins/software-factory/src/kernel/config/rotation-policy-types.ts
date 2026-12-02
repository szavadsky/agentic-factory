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
