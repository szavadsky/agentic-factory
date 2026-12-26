/**
 * Shared drain of a terminated Windows job: wait for the job to report no
 * active members, then for the processes it owned to leave the process table.
 */

import { hostOs } from "./os/index.js";
import type { JobContainment, OsProcess } from "./os/types.js";

/** Poll step while a terminated job's membership drains. */
const JOB_DRAIN_POLL_MS = 25;
/**
 * Longest a terminated job's drain is awaited before cleanup is unresolved.
 * Windows member termination lags past 2s on a loaded host, so its drain
 * budget covers that lag; POSIX has no job surface and keeps the tight bound.
 */
export const JOB_DRAIN_MS = hostOs().platform === "windows" ? 10_000 : 2_000;

/** What terminating and draining one job left to verify. */
interface JobDrainResult {
  /** The terminate call threw. */
  terminateError?: unknown;
  /** Reading the job's member list threw. */
  membershipError?: unknown;
  /** The job reported empty and its remembered members left the process table. */
  drained: boolean;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function addJobMembers(
  members: Set<number>,
  pids: readonly number[] | undefined,
): void {
  for (const pid of pids ?? []) members.add(pid);
}

async function waitForJobEmpty(
  job: JobContainment,
  members: Set<number>,
  deadline: number,
): Promise<{ timedOut: boolean; membershipError?: unknown }> {
  for (;;) {
    let active: number[] | undefined;
    try {
      active = job.activeProcesses();
    } catch (error) {
      return { timedOut: false, membershipError: error };
    }
    addJobMembers(members, active);
    if (active !== undefined && active.length === 0) return { timedOut: false };
    if (Date.now() >= deadline) return { timedOut: true };
    await wait(JOB_DRAIN_POLL_MS);
  }
}

function findSurvivors(
  processes: readonly OsProcess[],
  members: ReadonlySet<number>,
): Map<number, number | undefined> {
  const survivors = new Map<number, number | undefined>();
  for (const proc of processes) {
    if (members.has(proc.pid)) survivors.set(proc.pid, proc.startedAt);
  }
  return survivors;
}

function pruneSurvivors(
  survivors: Map<number, number | undefined>,
  processes: readonly OsProcess[],
): void {
  for (const pid of survivors.keys()) {
    const row = processes.find((proc) => proc.pid === pid);
    if (row === undefined) {
      survivors.delete(pid);
      continue;
    }
    const startedAt = survivors.get(pid);
    if (
      startedAt !== undefined &&
      row.startedAt !== undefined &&
      row.startedAt !== startedAt
    ) {
      survivors.delete(pid);
    }
  }
}

async function waitForMembersGone(
  members: ReadonlySet<number>,
  deadline: number,
): Promise<boolean> {
  let survivors: Map<number, number | undefined> | undefined;
  for (;;) {
    const processes = hostOs().processes();
    if (processes === undefined) return true;
    if (survivors === undefined) survivors = findSurvivors(processes, members);
    else pruneSurvivors(survivors, processes);
    if (survivors.size === 0) return true;
    if (Date.now() >= deadline) return false;
    await wait(JOB_DRAIN_POLL_MS);
  }
}

/**
 * Terminates `job` and waits for its members to be gone. A terminated job can
 * report no active members while the kernel is still tearing its processes
 * down, so once the job drains the process table is checked until every
 * remembered member has left it. A pid observed there is matched by start time,
 * so a later reuser is not waited on.
 */
export async function terminateAndDrainJob(
  job: JobContainment,
): Promise<JobDrainResult> {
  const members = new Set<number>();
  let membershipError: unknown;
  try {
    addJobMembers(members, job.activeProcesses());
  } catch (error) {
    membershipError = error;
  }
  let terminateError: unknown;
  try {
    job.terminate();
  } catch (error) {
    terminateError = error;
  }
  const result = (drained: boolean): JobDrainResult => ({
    ...(terminateError !== undefined ? { terminateError } : {}),
    ...(membershipError !== undefined ? { membershipError } : {}),
    drained,
  });
  if (membershipError !== undefined) return result(false);
  const deadline = Date.now() + JOB_DRAIN_MS;
  const empty = await waitForJobEmpty(job, members, deadline);
  if (empty.membershipError !== undefined) {
    membershipError = empty.membershipError;
    return result(false);
  }
  if (empty.timedOut) return result(false);
  if (members.size === 0) return result(true);
  return result(await waitForMembersGone(members, deadline));
}
