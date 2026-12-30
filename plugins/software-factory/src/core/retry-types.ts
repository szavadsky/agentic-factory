/** How one auto-retry is bounded; run by `retry.ts`. */
export interface RetryPolicy {
  /** Total tries, the first included. */
  attempts: number;
  /** Whether a failure is worth another try; any other one throws at once. */
  transient(error: unknown): boolean;
  /** The pause after failed try `attempt`, counted from 1. */
  delayMs(attempt: number): number;
}
