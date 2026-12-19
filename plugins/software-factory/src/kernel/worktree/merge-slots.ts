/** Merge-scratch slots: the bounded pool of reusable scratch trees concurrent landing preparations claim. */

import type { KernelRuntime } from "../types.js";
import type { MergeScratchLease } from "./merge-slots-types.js";
import { mergeScratchRoot } from "./names.js";

/**
 * Number of merge-scratch slots available for concurrent landing
 * preparations, bounded like the gates that judge them; each slot is a
 * reused scratch tree so setup survives between holders.
 */
export const MERGE_SCRATCH_SLOTS = 2;

type MergeScratchSlotPool = {
  free: number[];
  held: Set<MergeScratchLease>;
  waiters: Array<(lease: MergeScratchLease) => void>;
};

/** Slot pools keyed by merge-scratch root, one pool per root. */
const mergeScratchSlotPools = new Map<string, MergeScratchSlotPool>();

function mergeScratchSlotPool(
  runtime: Pick<KernelRuntime, "paths">,
): MergeScratchSlotPool {
  const key = mergeScratchRoot(runtime);
  let pool = mergeScratchSlotPools.get(key);
  if (!pool) {
    pool = {
      free: Array.from({ length: MERGE_SCRATCH_SLOTS }, (_, slot) => slot),
      held: new Set(),
      waiters: [],
    };
    mergeScratchSlotPools.set(key, pool);
  }
  return pool;
}

function leaseSlot(
  pool: MergeScratchSlotPool,
  slot: number,
): MergeScratchLease {
  const lease = { slot };
  pool.held.add(lease);
  return lease;
}

/**
 * Claims the lowest free merge-scratch slot for `runtime`'s root, or queues
 * FIFO until a holder releases one.
 */
export async function claimMergeScratchSlot(
  runtime: Pick<KernelRuntime, "paths">,
): Promise<MergeScratchLease> {
  const pool = mergeScratchSlotPool(runtime);
  if (pool.free.length > 0) {
    pool.free.sort((a, b) => a - b);
    return leaseSlot(pool, pool.free.shift() as number);
  }
  return new Promise<MergeScratchLease>((resolve) => {
    pool.waiters.push(resolve);
  });
}

/**
 * Releases a claimed slot: hands it to the oldest FIFO waiter under a new
 * lease, or returns it to the free list. Releasing a lease that is not
 * currently held is a no-op, so a double release — including by a previous
 * holder after a handoff — cannot corrupt the pool.
 */
export function releaseMergeScratchSlot(
  runtime: Pick<KernelRuntime, "paths">,
  lease: MergeScratchLease,
): void {
  const pool = mergeScratchSlotPool(runtime);
  if (!pool.held.has(lease)) return;
  pool.held.delete(lease);
  const waiter = pool.waiters.shift();
  if (waiter) {
    waiter(leaseSlot(pool, lease.slot));
    return;
  }
  pool.free.push(lease.slot);
  pool.free.sort((a, b) => a - b);
}
