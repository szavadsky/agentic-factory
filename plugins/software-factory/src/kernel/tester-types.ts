/** The tester's handle to the launch loop. */

export interface Tester {
  /**
   * Called when the launch ends. A tester still running is killed and recorded
   * `skipped`; a finished one is not waited for. Rethrows a failure the tester
   * could not record.
   */
  stop(): Promise<void>;
}
