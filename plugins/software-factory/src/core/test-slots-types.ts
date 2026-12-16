/** The request and release shapes of the host test-slot pool. */

import type { Os } from "./os/index.js";

export interface SlotRequest {
  dir: string;
  slots: number;
  /**
   * OS probes for liveness checks: one `processes` snapshot per poll;
   * legacy probes only as fallback when a snapshot cannot speak.
   */
  hostOs: Pick<Os, "processes"> &
    Partial<Pick<Os, "isProcessAlive" | "processStartTime">>;
  pid?: number;
  /**
   * When true, an existing slot holding the same claim (`pid startToken`)
   * satisfies the request so workers of one invocation share one slot.
   */
  shareClaim?: boolean;
  /** Polled while waiting; true abandons the wait. */
  cancelled?: () => boolean;
  /**
   * When set and no slot is claimed within it, `acquireTestSlot` throws
   * `TestSlotTimeoutError` naming the current holders; absent waits
   * indefinitely (subject to `cancelled`).
   */
  timeoutMs?: number;
  /** Called once, when every slot is held. */
  onWait?: () => void;
}

/** Releases the slot; idempotent and synchronous so an exit hook can call it. */
export type SlotRelease = () => void;
