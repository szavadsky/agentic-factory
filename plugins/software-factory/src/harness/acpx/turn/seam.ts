/** One seam shared by every spawn of an acpx turn attempt or probe. */

import { logger } from "../../../core/logger.js";
import { newSeamId } from "../../../core/seam-marker.js";
import {
  endSeam,
  SeamCleanupUnresolvedError,
  trackSeamGroup,
} from "../../../core/seam-processes.js";
import type { SeamRoot } from "../../../core/types.js";

/**
 * The seam one acpx turn attempt (or one probe) joins: its setup commands, the
 * prompt and the usage command all carry the same marker, and each spawn adds
 * its own root window. The ancestry walk therefore seeds from every command
 * the seam ran, not only the one that outlived it.
 */
export class AcpxSeam {
  readonly seamId = newSeamId();
  private readonly roots: SeamRoot[] = [];
  private readonly releases: Array<() => void> = [];
  private readonly captured: number[] = [];
  private abnormal = false;
  private ended = false;

  constructor(private readonly cwd: string) {}

  /** Tracks one spawned leader and opens its root window. */
  spawn(pid: number, spawnedAt: number = Date.now()): void {
    this.roots.push({ pid, spawnedAt, endedAt: 0 });
    this.releases.push(trackSeamGroup(this.cwd, pid, this.seamId));
  }

  /** Closes the window of a tracked spawn; a pid is tracked at most once. */
  exit(pid: number, endedAt: number = Date.now()): void {
    const root = this.roots.find(
      (candidate) => candidate.pid === pid && candidate.endedAt === 0,
    );
    if (root !== undefined) root.endedAt = endedAt;
  }

  /** Records that a spawn ended abnormally: timeout, abort or signal. */
  markAbnormal(): void {
    this.abnormal = true;
  }

  /** Records process groups snapshotted before a leader was signalled. */
  capture(groups: readonly number[]): void {
    this.captured.push(...groups);
  }

  /**
   * Ends the seam once. A phase that spawned nothing (a pre-aborted prompt or
   * a failed spawn) left no tracking and nothing to walk, so it does not read
   * as a cleanup.
   */
  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (this.roots.length === 0) return;
    const roots = this.roots.map((root) => ({
      ...root,
      endedAt: root.endedAt > 0 ? root.endedAt : Date.now(),
    }));
    await endSeam({
      seamId: this.seamId,
      pid: roots[roots.length - 1]?.pid,
      captured: this.captured,
      abnormal: this.abnormal,
      release: () => {
        for (const release of this.releases) release();
      },
      roots,
    });
  }
}

/**
 * Ends a seam whose cleanup policy is a warning: an unavailable process table
 * keeps its unresolved record for the gate sweep instead of failing the turn
 * (`harness-settlement` owns surfacing it with the result).
 */
export async function settleAcpxSeam(seam: AcpxSeam): Promise<void> {
  try {
    await seam.end();
  } catch (error) {
    if (error instanceof SeamCleanupUnresolvedError) {
      logger.warn(`[acpx] ${error.message}`);
      return;
    }
    throw error;
  }
}
