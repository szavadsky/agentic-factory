/** What the front turn hands the launch: its action and the reason for a stop. */

/** What the launch does after the front turn (or after reading an existing class). */
type FrontAction = "boundary" | "dispatch" | "blocked" | "infra" | "stop-file";

export interface FrontResult {
  action: FrontAction;
  /** Goal-relative front pack, only when this turn prepared one for a bigger goal. */
  packPath?: string;
  /** Why the front ended the launch as blocked or infra. */
  cause?: string;
  /** the front turn's bare infra stop cause, when it stopped on infrastructure. */
  stopCause?: string;
  /** The infra stop's details, so readiness timeouts classify as outages. */
  stopDetails?: string;
  /** Which ingestion step the stop came from: a step, or the classifier, or a runner error. */
  step?: string;
}
