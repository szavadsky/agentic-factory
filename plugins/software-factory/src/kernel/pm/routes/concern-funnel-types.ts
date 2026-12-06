/** Shapes the concerns-turn write checks return. */

/** What a concerns turn wrote: the task files that carry concern keys. */
export interface ConcernWrites {
  /** New tasks the turn filed with `source: concern: <iteration>`. */
  filed: Set<string>;
  /** Existing pending tasks the turn folded concern keys into. */
  folded: Set<string>;
  findings: string[];
}
