/** The launch's session shapes. */

import type { CacheTtl } from "../harness/types.js";
import type { Steer } from "./mailbox.js";

export interface LaunchSessions {
  launchId: string;
  dir: string;
}

/** Retention configuration for the session store. */
export interface SessionStoreConfig {
  dir: string;
  keepRuns: number;
  retention: CacheTtl;
  acpxRetentionHours: number;
}

/** A live PM turn that can take a steer mid-flight. */
export interface LiveSteerSink {
  /** Delivers and claims one steer; false leaves it queued for a later turn. */
  inject(steer: Steer): Promise<boolean>;
}
