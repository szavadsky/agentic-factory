import { readLeaseStoreStatus } from "../../src/core/lease-store.js";

/** Semaphore names currently held in the lease store at `dbPath`. */
export function leaseHoldNames(dbPath: string): string[] {
  return readLeaseStoreStatus({ dbPath }).holds.flatMap((hold) =>
    hold.semaphores.map((sem) => sem.name),
  );
}
