/** Liveness, pid files and cleanup for tests that spawn a process tree. */

import fs from "node:fs";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The pids a fake worker recorded, one per line; empty when none yet. */
export function readPids(file: string): number[] {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

/**
 * A killed worker's reap can trail its parent's exit by one scheduler turn,
 * so poll instead of assuming an exited parent has already removed it.
 */
export async function waitDead(
  pids: number[],
  timeoutMs = 5000,
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter((pid) => isAlive(pid));
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 10));
    alive = alive.filter((pid) => isAlive(pid));
  }
  return alive;
}

/** Waits for a fake worker to record its first lingering pid. */
export async function waitForPids(file: string): Promise<number[]> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const pids = readPids(file);
    if (pids.length > 0) return pids;
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 10));
  }
  throw new Error(`timed out waiting for pids in ${file}`);
}

/** Waits for a fake worker to record a single pid in `pidFile`. */
export async function waitForPid(pidFile: string): Promise<number> {
  const [pid] = await waitForPids(pidFile);
  if (pid === undefined) {
    throw new Error(`timed out waiting for pids in ${pidFile}`);
  }
  return pid;
}

/** Best-effort cleanup so a failed assertion leaks no fake worker. */
export function killPids(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process is already gone or cannot be signalled.
    }
  }
}
