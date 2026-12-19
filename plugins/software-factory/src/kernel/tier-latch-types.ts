/** The non-quota tier latch's leg and call shapes. */

import type { ResolvedTier } from "./flow-types.js";
import type { PoolReset } from "./quota-pools-types.js";

/** One tier leg: the harness, model and effort a failure latches. */
export type TierLeg = Pick<ResolvedTier, "harness" | "model" | "effort">;

/** Latch state of one tier leg in this launch. */
export type TierLatchState = "free" | "cooling" | "due" | "probing";

/** What one tier call may do with the leg's latch. */
export type TierCall =
  | { kind: "free" }
  | { kind: "latched" }
  | { kind: "probe"; claim: PoolReset };

/** How a probe call ended, for settling its claim. */
export type TierProbeOutcome = "served" | "failed" | "inconclusive";
