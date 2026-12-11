/** The turn classification and outage stop shapes every caller consumes. */

import type { AgentTurnResult } from "./agent/types.js";

/** A harness-reported outage stop, bare cause plus its scrubbed detail. */
export interface OutageStop {
  cause: string;
  details?: string;
}

/** One turn result, classified once for every caller. */
export type TurnClassification =
  | { kind: "ran"; outcome: NonNullable<AgentTurnResult["outcome"]> }
  | { kind: "outage"; cause: string; details?: string }
  | { kind: "failed"; evidence: string };
