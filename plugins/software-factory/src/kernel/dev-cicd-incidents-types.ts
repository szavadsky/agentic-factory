/**
 * Internal derivation state for dev-raised CI/CD incidents: the mutable
 * pending-queue record the raise, pipeline and escalation passes mutate,
 * and the raised-concern shape those passes read.
 */

import type { CicdConcernKind } from "./types/outcome.js";
import type {
  CicdIncidentDisposition,
  DevPipelineOutcome,
  OpenDevCicdConcern,
} from "./types.js";

export type RaisedConcern = Pick<
  OpenDevCicdConcern,
  "kind" | "summary" | "evidence"
>;

export interface Incident {
  identity: string;
  evidenceKey: string;
  /** Every raise merged into this incident, by record seq. */
  raises: number[];
  concernSeq: number;
  slug: string;
  step: string;
  repo?: string;
  kind: CicdConcernKind;
  summary: string;
  evidence?: string;
  /** `slug step rN` of the record that first raised the incident. */
  source: string;
  state: "pending" | "owned" | "addressed";
  pipelineSeq?: number;
  pipelineOutcome?: DevPipelineOutcome;
  pipelineSummary?: string;
  pipelineWorktree?: string;
  couldNotStart?: true;
  blocking?: boolean;
  /** Slug of the emergency repair task created for this incident, if any. */
  repairSlug?: string;
  /** The owned incident this pending raise repeats. */
  repeatOf?: CicdIncidentDisposition;
  /** What owns the incident once it leaves the pending queue. */
  disposition?: CicdIncidentDisposition;
}
