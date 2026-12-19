/**
 * Windows job containment per seam: every seam launch (gate or
 * harness) is enrolled, owned through `endSeam` and tracked removal.
 * Each launch is created suspended and enrolled in the seam's job before
 * it is resumed, so membership is captured at the launch boundary —
 * before its first action — and a descendant of a member that exited at
 * once stays owned through cleanup when `endSeam` terminates the job.
 * POSIX has no job surface here (process groups own their members), and
 * every operation is a no-op there.
 *
 * A failed job creation or enrollment throws before the launch runs and
 * leaves no process running: the launch surfaces the error, and the seam's
 * job (when one was created) is still terminated and closed at seam end, so
 * a cleanup failure surfaces there instead of leaking. No launch proceeds
 * uncontained, and there is no spawn-then-kill fallback.
 */

import { hostOs } from "./os/index.js";
import type {
  JobContainment,
  SpawnProcessRequest,
  SpawnedProcess,
} from "./os/types.js";

/** Live jobs by seam id; each entry is owned until its seam ends. */
const seamJobs = new Map<string, JobContainment>();

/** Poll step while a terminated job's membership drains. */
const JOB_DRAIN_POLL_MS = 25;
/**
 * Longest a terminated job's drain is awaited before cleanup is unresolved.
 * Windows member termination lags past 2s on a loaded host (the same spawn
 * latency that puts loaded taskkill spawns near 10s), so its drain budget
 * covers that lag; POSIX has no seam job and keeps the tight bound.
 */
export const JOB_DRAIN_MS = hostOs().platform === "windows" ? 10_000 : 2_000;

/**
 * Starts one seam launch of `seamId`: creates the seam's job at its first
 * launch, then spawns through `Os.spawnProcess`, which enrolls the suspended
 * process in that job before resuming it. On POSIX (no job surface) this is
 * an ordinary spawn. Throws naming the failure when job creation, the
 * spawn, or enrollment fails; then no process is left running.
 */
export function spawnSeamProcess(
  seamId: string,
  request: SpawnProcessRequest,
): SpawnedProcess {
  let job = seamJobs.get(seamId);
  if (job === undefined) {
    const created = hostOs().createJobContainment();
    if (created === undefined) return hostOs().spawnProcess(request);
    job = created;
    seamJobs.set(seamId, job);
  }
  return hostOs().spawnProcess(request, job);
}

/** Whether `seamId` owns a live job that seam end must still terminate. */
export function seamJobOwned(seamId: string): boolean {
  return seamJobs.has(seamId);
}

/**
 * Ends a seam's job: terminates every remaining member — including
 * descendants of members that already exited — and verifies the job drains.
 * Returns the cleanup failure when termination, drain verification, or
 * closing fails; `undefined` when there is no job or its drain is verified
 * empty. The job is closed either way, so a failure never leaks the handle.
 */
export async function terminateSeamJob(
  seamId: string,
): Promise<Error | undefined> {
  const job = seamJobs.get(seamId);
  if (job === undefined) return undefined;
  seamJobs.delete(seamId);
  let failure: Error | undefined;
  try {
    job.terminate();
    const deadline = Date.now() + JOB_DRAIN_MS;
    let drained = false;
    for (;;) {
      const active = job.activeProcesses();
      if (active !== undefined && active.length === 0) {
        drained = true;
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, JOB_DRAIN_POLL_MS));
    }
    if (!drained) {
      failure = new Error(
        `the seam job for seam ${seamId} did not drain within ${JOB_DRAIN_MS} ms`,
      );
    }
  } catch (error) {
    failure =
      error instanceof Error
        ? error
        : new Error(
            `terminating the seam job for seam ${seamId} failed: ${String(error)}`,
          );
  }
  try {
    job.close();
  } catch (error) {
    const closeFailure =
      error instanceof Error
        ? error
        : new Error(
            `closing the seam job for seam ${seamId} failed: ${String(error)}`,
          );
    failure =
      failure === undefined
        ? closeFailure
        : new Error(
            `${failure.message}; closing the seam job also failed: ${closeFailure.message}`,
          );
  }
  return failure;
}

/**
 * Turns a launch failure into the error to throw after terminating and closing
 * any seam job the launch created, reporting a cleanup failure beside it.
 */
export async function seamLaunchError(
  seamId: string,
  error: unknown,
): Promise<Error> {
  const launchError = error instanceof Error ? error : new Error(String(error));
  const cleanupFailure = await terminateSeamJob(seamId);
  if (!cleanupFailure) return launchError;
  return new Error(
    `${launchError.message}; seam job cleanup also failed: ${cleanupFailure.message}`,
    { cause: cleanupFailure },
  );
}
