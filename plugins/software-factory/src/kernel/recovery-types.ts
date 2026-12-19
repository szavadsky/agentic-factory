/** The recovery liveness surface: what proving a stamped record owner still lives needs from the host OS. */

import type { Os } from "../core/os/types.js";

/** The OS surface proving a stamped owner still lives. */
export type OwnerLivenessOs = Pick<
  Os,
  "isProcessAlive" | "processStartTime" | "bootId"
>;
