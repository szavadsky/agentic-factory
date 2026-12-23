/** The goal-start step sequence's result. */

export interface IngestionResult {
  /** A failing step's cause; absent when every step completed. */
  cause?: string;
  /** Which step failed. */
  step?: string;
  /** A failed turn's bare infra stop cause, when the stop carries one. */
  stopCause?: string;
  /** The infra stop's details, so readiness timeouts classify as outages. */
  stopDetails?: string;
  /** The step ended blocked on input only the user can supply, not as infra. */
  blocked?: boolean;
}
