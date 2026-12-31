/** One seam shared by every spawn of an acpx turn attempt or probe. */

import { logger } from "../../../core/logger.js";
import { seamJobOwned } from "../../../core/seam-job.js";
import { newSeamId } from "../../../core/seam-marker.js";
import { endSeam, trackSeamGroup } from "../../../core/seam-processes.js";
import { errorMessage } from "../../../core/text.js";
import type { CapturedGroup, SeamRoot } from "../../../core/types.js";

/**
 * The seam one acpx turn attempt (or one probe) joins: its setup commands, the
 * prompt and the usage command all carry the same marker, and each spawn adds
 * its own root window. The ancestry walk therefore seeds from every command
 * the seam ran, not only the one that outlived it.
 */
export class AcpxSeam {
  readonly seamId = newSeamId();
  private readonly roots: SeamRoot[] = [];
  /** Wrapper-reported harness windows; their groups live inside the wrapper's tracked group. */
  private readonly harnessRoots: SeamRoot[] = [];
  private readonly releases: Array<() => void> = [];
  private readonly captured: CapturedGroup[] = [];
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

  /** Records a wrapper-reported harness window; the wrapper's group covers its liveness. */
  harness(pid: number, spawnedAt: number): void {
    this.harnessRoots.push({ pid, spawnedAt, endedAt: 0 });
  }

  /** Closes a wrapper-reported harness window at its reported exit. */
  harnessExit(pid: number, endedAt: number): void {
    const root = this.harnessRoots.find(
      (candidate) => candidate.pid === pid && candidate.endedAt === 0,
    );
    if (root !== undefined) root.endedAt = endedAt;
  }

  /** Records that a spawn ended abnormally: timeout, abort or signal. */
  markAbnormal(): void {
    this.abnormal = true;
  }

  /** Records process groups snapshotted before a leader was signalled. */
  capture(groups: readonly CapturedGroup[]): void {
    this.captured.push(...groups);
  }

  /**
   * Ends the seam once. A phase that spawned nothing (a pre-aborted prompt or
   * a failed spawn) left no tracking and nothing to walk, so it does not read
   * as a cleanup, but a phase that spawned nothing but created a seam job
   * still ends it.
   */
  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (
      this.roots.length === 0 &&
      this.harnessRoots.length === 0 &&
      !seamJobOwned(this.seamId)
    ) {
      return;
    }
    const roots = [...this.roots, ...this.harnessRoots].map((root) => ({
      ...root,
      endedAt: root.endedAt > 0 ? root.endedAt : Date.now(),
    }));
    await endSeam({
      seamId: this.seamId,
      pid: this.roots[this.roots.length - 1]?.pid,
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
 * Ends the seam once. Cleanup never changes what the turn decided: a failed
 * settlement is logged with what blocked it, and the later sweeps of this
 * launch (every seam end, and the removal of the worktree) take up what is
 * left. Returns whether the cleanup was verified.
 */
export async function settleAcpxSeam(seam: AcpxSeam): Promise<boolean> {
  try {
    await seam.end();
    return true;
  } catch (error) {
    logger.warn(`[factory] ${errorMessage(error)}; a later sweep retries it`);
    return false;
  }
}
