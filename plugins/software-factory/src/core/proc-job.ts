/**
 * Per-run Windows job containment for shell-string commands without a seam:
 * the job dies with its timeout or abort, and a command that ends normally
 * releases the job without terminating surviving background processes.
 */

import { JOB_DRAIN_MS, terminateAndDrainJob } from "./job-drain.js";
import type { JobContainment } from "./os/types.js";

/** One error's text, for cleanup evidence. */
export function jobErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The job a run tracks: released on normal exit, terminated on abort/timeout. */
export class ProcessJob {
  private job: JobContainment | undefined;
  private draining = false;
  private failureText: string | undefined;
  private onDrained: (() => void) | undefined;

  constructor(job: JobContainment) {
    this.job = job;
  }

  get drainingNow(): boolean {
    return this.draining;
  }

  get failure(): string | undefined {
    return this.failureText;
  }

  /** Release a normally ended command's job without killing its survivors. */
  release(): void {
    const job = this.job;
    if (job === undefined) return;
    this.job = undefined;
    try {
      job.release();
    } catch (error) {
      this.record(`releasing the Windows job failed: ${jobErrorText(error)}`);
    }
  }

  /** Terminate a timed-out or aborted command's job and wait for its drain. */
  terminate(
    pid: number | undefined,
    onBeforeKill?: (pid: number) => void,
  ): void {
    const job = this.job;
    if (job === undefined) return;
    this.job = undefined;
    this.draining = true;
    if (pid !== undefined && pid > 0) onBeforeKill?.(pid);
    void this.drain(job, pid);
  }

  /** Closes a job that ended without release or termination. */
  close(): void {
    const job = this.job;
    if (job === undefined) return;
    this.job = undefined;
    try {
      job.close();
    } catch (error) {
      this.record(`closing the Windows job failed: ${jobErrorText(error)}`);
    }
  }

  /** Defers `callback` to the drain when one is pending; false when none is. */
  deferFinish(callback: () => void): boolean {
    if (!this.draining) return false;
    this.onDrained = callback;
    return true;
  }

  private record(message: string): void {
    this.failureText =
      this.failureText === undefined
        ? message
        : `${this.failureText}; ${message}`;
  }

  private async drain(
    job: JobContainment,
    pid: number | undefined,
  ): Promise<void> {
    const result = await terminateAndDrainJob(job);
    if (result.terminateError !== undefined) {
      this.record(
        `terminating the job for pid ${pid ?? "unknown"} failed: ${jobErrorText(result.terminateError)}`,
      );
    }
    if (result.membershipError !== undefined) {
      this.record(
        `reading the job membership for pid ${pid ?? "unknown"} failed: ${jobErrorText(result.membershipError)}`,
      );
    }
    if (!result.drained && result.membershipError === undefined) {
      this.record(
        `the job for pid ${pid ?? "unknown"} did not drain within ${JOB_DRAIN_MS} ms`,
      );
    }
    try {
      job.close();
    } catch (error) {
      this.record(
        `closing the Windows job for pid ${pid ?? "unknown"} failed: ${jobErrorText(error)}`,
      );
    }
    this.draining = false;
    const callback = this.onDrained;
    this.onDrained = undefined;
    callback?.();
  }
}

/**
 * Distinct cleanup evidence from the job beside the runner's own unverified
 * termination evidence.
 */
export function mergeJob(
  job: ProcessJob | undefined,
  evidence: string | undefined,
): string | undefined {
  const jobFailure = job?.failure;
  if (jobFailure === undefined) return evidence;
  return evidence === undefined ? jobFailure : `${evidence}; ${jobFailure}`;
}
