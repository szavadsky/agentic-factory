/** The launch ledger's public shape, held apart from its file operations. */

/**
 * One spawned child group: its pgid and the leader's recorded identity. New
 * registrations record the claim's captured opaque token alone, never a
 * later pid lookup; legacy entries may also carry `startedAt` (epoch ms from
 * the host process snapshot) alongside that token, and both are verified
 * when present.
 */
export interface LaunchLedgerEntry {
  pgid: number;
  /** The leader's creation instant in epoch ms; present only when recorded with the claim's token from one observation or in a legacy entry. */
  startedAt?: number;
  /** The opaque start token captured with the claim, or the legacy token an earlier ledger recorded; absent when the host would not say. */
  startTime?: string;
}
