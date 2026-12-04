/** The request and release shapes of the host test-slot pool. */

import type { Os } from "./os/index.js";

export interface SlotRequest {
  dir: string;
  slots: number;
  hostOs: Pick<Os, "isProcessAlive" | "processStartTime">;
  pid?: number;
  /**
   * When true, an existing slot holding the same claim (`pid startTime`)
   * satisfies the request so workers of one invocation share one slot.
   */
  shareClaim?: boolean;
  /** Polled while waiting; true abandons the wait. */
  cancelled?: () => boolean;
  /** Called once, when every slot is held. */
  onWait?: () => void;
}

/** Releases the slot; idempotent and synchronous so an exit hook can call it. */
export type SlotRelease = () => void;
