import { ConsoleReportChannel } from "../../core/os/console-report.js";
import { seamJobOwned } from "../../core/seam-job.js";
import {
  captureSeamTree,
  endSeam,
  trackSeamGroup,
} from "../../core/seam-processes.js";
import type { CapturedGroup, SeamRoot } from "../../core/types.js";

/**
 * The seam one `omp --mode rpc` process belongs to: its tracked group, the
 * console-wrapper report behind its exit facts, and the single settlement
 * that reaps the seam's tree when the process ends.
 */
export class OmpRpcSeam {
  /** The wrapper's side channel; read once at the wrapper's exit. */
  readonly report: ConsoleReportChannel;
  /** When the spawn was attempted; seam roots and log evidence start here. */
  readonly spawnedAt: number;
  private readonly seamId: string;
  private readonly cwd: string;
  private pid = 0;
  private release: (() => void) | undefined;
  private captured: CapturedGroup[] = [];
  private endedAt = 0;
  private settlement: Promise<void> | undefined;
  private failureError: Error | undefined;

  constructor(seamId: string, cwd: string, reportPath: string | undefined) {
    this.seamId = seamId;
    this.cwd = cwd;
    this.report = new ConsoleReportChannel(reportPath);
    this.spawnedAt = Date.now();
  }

  /** Records the spawned leader and tracks its group for seam reaping. */
  attach(pid: number): void {
    this.pid = pid;
    if (pid > 0) this.release = trackSeamGroup(this.cwd, pid, this.seamId);
  }

  /** Snapshots the leader's tree so settlement can reap exactly that group. */
  capture(): void {
    this.captured = captureSeamTree(this.pid);
  }

  /** Stamps the leader's exit once; later exits keep the first stamp. */
  markEnded(): void {
    if (this.endedAt <= 0) this.endedAt = Date.now();
  }

  /** The failed settlement, once a settlement path has run it. */
  failure(): Error | undefined {
    return this.failureError;
  }

  /**
   * Joins the one seam settlement. The first path to observe the end names its
   * abnormal flag; every later path — exit, close or abort — awaits the same
   * run, so a delayed settlement is never overtaken by a later close.
   */
  begin(abnormal: boolean): Promise<void> {
    this.settlement ??= this.settle(abnormal);
    return this.settlement;
  }

  /** Ends the seam once via the shared `endSeam` ordering; failures stay for the turn result. */
  private async settle(abnormal: boolean): Promise<void> {
    const release = this.release;
    this.release = undefined;
    if (this.pid <= 0 && !seamJobOwned(this.seamId)) return;
    const roots: SeamRoot[] = [];
    if (this.spawnedAt > 0) {
      roots.push({
        pid: this.pid,
        spawnedAt: this.spawnedAt,
        endedAt: this.endedAt || Date.now(),
      });
    }
    const harness = this.report.harnessWindow();
    if (harness !== undefined) {
      roots.push({
        pid: harness.pid,
        spawnedAt: harness.spawnedAt,
        endedAt: harness.endedAt > 0 ? harness.endedAt : Date.now(),
      });
    }
    try {
      await endSeam({
        seamId: this.seamId,
        pid: this.pid,
        captured: this.captured,
        abnormal,
        release,
        roots,
      });
    } catch (error) {
      this.failureError =
        error instanceof Error ? error : new Error(String(error));
    }
  }
}
