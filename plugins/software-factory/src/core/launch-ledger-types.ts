/** The launch ledger's public shape, held apart from its file operations. */

/** One spawned child group: its pgid and the leader's opaque start token. */
export interface LaunchLedgerEntry {
  pgid: number;
  startTime?: string;
}
