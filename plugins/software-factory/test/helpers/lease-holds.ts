import { readLeaseStoreStatus } from "../../src/core/lease-store.js";

/** Semaphore names currently held in the lease store at `dbPath`. */
export function leaseHoldNames(dbPath: string): string[] {
  return readLeaseStoreStatus({ dbPath }).holds.flatMap((hold) =>
    hold.semaphores.map((sem) => sem.name),
  );
}

/** Number of store holds at `dbPath` whose semaphores include `name`. */
export function leaseHeldCount(dbPath: string, name: string): number {
  return readLeaseStoreStatus({ dbPath }).holds.filter((hold) =>
    hold.semaphores.some((sem) => sem.name === name),
  ).length;
}
