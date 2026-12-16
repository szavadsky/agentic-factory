/** The launch ledger's public shape, held apart from its file operations. */

/**
 * One spawned child group: its pgid and the leader's start identity. New
 * entries carry `startedAt` (epoch ms from the host process snapshot) when
 * the host reports one; `startTime` is the legacy opaque token an older
 * ledger recorded, kept readable so a legacy entry still resolves.
 */
export interface LaunchLedgerEntry {
  pgid: number;
  /** The leader's creation instant in epoch ms, when the host snapshot reports it. */
  startedAt?: number;
  /** The legacy opaque start token, recorded alongside `startedAt` when the host could read one; absent when it could not. */
  startTime?: string;
}
