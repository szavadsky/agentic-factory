/** The tester's handle to the launch loop. */

/** Step of the tester's records: the script record with the gate checks and the agent turn with the concerns. */
export const TESTER_STEP = "tester";

export interface Tester {
  /**
   * Called when the launch ends. A tester still running is killed and recorded
   * `skipped`; a finished one is not waited for. Rethrows a failure the tester
   * could not record.
   */
  stop(): Promise<void>;
}
