/**
 * Per-run Windows job containment for shell-string commands without a seam:
 * the job dies with its timeout or abort, and a command that ends normally
 * releases the job without terminating surviving background processes.
 */

import { hostOs } from "./os/index.js";
import type {
  JobContainment,
  SpawnedProcess,
  SpawnProcessRequest,
} from "./os/types.js";
import { JOB_DRAIN_MS } from "./seam-job.js";

/** Poll step while a terminated job's membership drains. */
const JOB_DRAIN_POLL_MS = 25;

/** One error's text, for cleanup evidence. */
function jobErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A spawn failure in Node's usual `<code>: <message>` form when the code is absent. */
function shellSpawnError(error: unknown): string {
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as NodeJS.ErrnoException).code;
  if (code !== undefined && !err.message.includes(code)) {
    return `${code}: ${err.message}`;
  }
  return err.message;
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
    try {
      job.terminate();
    } catch (error) {
      this.record(
        `terminating the job for pid ${pid ?? "unknown"} failed: ${jobErrorText(error)}`,
      );
    }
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
    let drained = false;
    let membershipFailed = false;
    const deadline = Date.now() + JOB_DRAIN_MS;
    for (;;) {
      try {
        const active = job.activeProcesses();
        if (active !== undefined && active.length === 0) {
          drained = true;
          break;
        }
      } catch (error) {
        membershipFailed = true;
        this.record(
          `reading the job membership for pid ${pid ?? "unknown"} failed: ${jobErrorText(error)}`,
        );
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, JOB_DRAIN_POLL_MS),
      );
    }
    if (!drained && !membershipFailed) {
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

/** The fallback spawn for a command that does not get its own job. */
type SpawnFallback = (
  executable: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
) => { child: SpawnedProcess } | { stderr: string };

/** A spawned child with the per-run job it was enrolled in, when any. */
type LaunchedProcess =
  { child: SpawnedProcess; job?: ProcessJob } | { stderr: string };

/**
 * Spawns a shell-string command in its own Windows job when the host offers
 * one, otherwise through `fallback`. Argument arrays and POSIX commands keep
 * the cheap fallback; a failed job spawn leaves no job open.
 */
export function spawnForRun(
  cmd: string | string[],
  executable: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  fallback: SpawnFallback,
): LaunchedProcess {
  if (typeof cmd === "string") {
    let job: JobContainment | undefined;
    try {
      job = hostOs().createJobContainment();
    } catch (error) {
      return { stderr: shellSpawnError(error) };
    }
    if (job !== undefined) {
      const request: SpawnProcessRequest = {
        executable,
        args,
        cwd,
        env,
        detached: true,
      };
      try {
        const child = hostOs().spawnProcess(request, job);
        return { child, job: new ProcessJob(job) };
      } catch (error) {
        try {
          job.close();
        } catch (cleanupError) {
          return {
            stderr: `${shellSpawnError(error)}; closing its Windows job also failed: ${jobErrorText(cleanupError)}`,
          };
        }
        return { stderr: shellSpawnError(error) };
      }
    }
  }
  return fallback(executable, args, cwd, env);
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
