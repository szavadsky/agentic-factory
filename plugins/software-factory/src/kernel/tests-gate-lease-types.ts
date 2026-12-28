/** Resolved tests-gate lane requests; `slow` falls back to the gate scope. */
import type { LeaseSemaphoreRequest } from "../core/lease-store-types.js";

export interface TestsGateLeaseRequests {
  gate: LeaseSemaphoreRequest;
  slow: LeaseSemaphoreRequest;
}
