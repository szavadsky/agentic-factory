/** Concern history shapes: the kernel-written decision record and its pack summary. */

import type { ConcernDisposition } from "./concern-disposition-types.js";

/** One concern with a standing decision since the audience's last plan. */
export interface ConcernDecisionSummary {
  id: string;
  kind: string;
  text: string;
  decision: ConcernDisposition["kind"];
  /** Who decided: the PM, plan checker, architect, or the task/kernel fact that closed it. */
  decider: string;
  reason?: string;
  task?: string;
}

/** The context pack's short summary of concerns decided since the last plan. */
export interface ConcernHistoryPack {
  decided: ConcernDecisionSummary[];
}
