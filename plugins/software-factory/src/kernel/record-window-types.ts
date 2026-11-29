/** Window bounds and scanned concern rows shared by status and since. */

import type { RecordedConcern, StepRecord } from "./types.js";

/**
 * A `since` bound: a record seq (`02750`) or an instant (ISO timestamp, epoch
 * millis). The bound itself is included in the window.
 */
export type SinceBound =
  | { kind: "seq"; seq: number }
  | { kind: "time"; at: number };

/** One non-dismissed outcome concern with the record that raised it. */
export interface RecordConcern {
  record: StepRecord;
  concern: RecordedConcern;
  /** 0-based position in the record's own outcome concerns. */
  index: number;
}
