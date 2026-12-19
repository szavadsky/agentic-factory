/**
 * One claim on a merge-scratch slot. The lease object's identity is the
 * ownership token: releasing a lease that is no longer held (already
 * released, or superseded by a FIFO handoff) is a no-op.
 */
export interface MergeScratchLease {
  readonly slot: number;
}
