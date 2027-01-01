/** The plan review's delivered round. */

import type { OutageStop } from "./outage-retry.js";
import type { PlanReviewOutcome } from "./types.js";

export interface PlanReviewRound {
  /** Undefined when no reviewer delivered a findings outcome. */
  findings: PlanReviewOutcome | undefined;
  /** The aliases that delivered a valid findings outcome, in run order. */
  reviewers: string[];
  /** Set only for an owner-only fault; the caller ends the consult on it. */
  infra?: OutageStop;
}
