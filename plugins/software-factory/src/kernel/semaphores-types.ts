/** The merged semaphore declarations and the cross-layer conflicts pre-flight reports. */

import type { SemaphoreDeclaration } from "../core/semaphores-types.js";

export type ConfigLayer = "repo" | "process" | "run";

/** A later layer declaring a name another layer already declared with another max or backpressure rule. */
export interface SemaphoreConflict {
  name: string;
  /** The later declaration's max. */
  max: number;
  /** The max the earlier layer declared. */
  previousMax: number;
  layer: ConfigLayer;
  field?: "backpressure" | "tier";
  /** Detail message for a backpressure conflict. */
  message?: string;
}

/** Every distinct declaration from the three layers, plus conflicts. */
export interface MergedSemaphores {
  declarations: SemaphoreDeclaration[];
  conflicts: SemaphoreConflict[];
}

/** A snapshot of semaphore maxima before and after a config reload. */
export interface SemaphoreMaximaSnapshot {
  before: Record<string, number>;
  after: Record<string, number>;
}
