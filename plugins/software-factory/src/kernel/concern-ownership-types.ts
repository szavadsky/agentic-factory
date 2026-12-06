/** Shapes the concern ownership rules read and return. */

/** One record that raised an item, by the task that raised it. */
export interface ConcernRaise {
  slug: string | undefined;
  seq: number;
}

/** The task that owns one key, and whether it is still open work. */
export interface ConcernOwner {
  slug: string;
  open: boolean;
}
