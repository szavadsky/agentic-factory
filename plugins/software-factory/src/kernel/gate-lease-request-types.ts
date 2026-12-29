/** The shapes of a repo gate's lease request. */

import type {
  LeaseResourceMinimum,
  LeaseSemaphoreRequest,
} from "../core/lease-store-types.js";

/** Exactly what one repo gate's lease asks for. */
export interface GateLeaseRequest {
  semaphores: LeaseSemaphoreRequest[];
  minimum?: LeaseResourceMinimum;
  /** The gate's configured wait limit; absent uses the shared default. */
  waitMs?: number;
}
