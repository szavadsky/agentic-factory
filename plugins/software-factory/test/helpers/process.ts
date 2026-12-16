/** Liveness, pid files and cleanup for tests that spawn a process tree. */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { childEnv } from "../../src/core/env.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { trackSeamGroup } from "../../src/core/seam-processes.js";
import { SPAWN_ALLOWANCE_MS } from "./host-latency.js";

const PROCESS_WAIT_MS = 5_000 + SPAWN_ALLOWANCE_MS;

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
  timeoutMs = PROCESS_WAIT_MS,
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
export async function waitForPids(
  file: string,
  timeoutMs = 30_000 + SPAWN_ALLOWANCE_MS,
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pids = readPids(file);
    if (pids.length > 0) return pids;
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 10));
  }
  throw new Error(`timed out waiting for pids in ${file}`);
}

/** Waits for a fake worker to record a single pid in `pidFile`. */
export async function waitForPid(
  pidFile: string,
  timeoutMs = 30_000 + SPAWN_ALLOWANCE_MS,
): Promise<number> {
  const [pid] = await waitForPids(pidFile, timeoutMs);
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

/**
 * The environment a test child needs to count as a seam's member: the seam
 * marker over the inherited environment. A seam never tracked reads as ended.
 */
export function seamEnv(seamId: string): Record<string, string> {
  return childEnv({ seam: seamId });
}

/**
 * A detached, unref'd `sleep 30`; returns its pid, which is also its group id.
 */
export function spawnSleepGroup(
  options: string | { cwd?: string; env?: Record<string, string> } = {},
): number {
  const cwd = typeof options === "string" ? options : options.cwd;
  const env = typeof options === "string" ? undefined : options.env;
  const child = spawn("sleep", ["30"], {
    cwd,
    detached: true,
    stdio: "ignore",
    env,
  });
  child.unref();
  if (child.pid === undefined) throw new Error("sleep did not spawn");
  return child.pid;
}

/** A tracked live `sleep` seam under `dir`; `release` ends its registration. */
export function spawnLiveSeam(dir: string): {
  pid: number;
  release: () => void;
} {
  const seamId = newSeamId();
  // 60s outlasts a Windows turn teardown measured at 14.7s in
  // harness-exit-lifecycle (the 10s sleeper expired before its live-seam assertion).
  const child = spawn("sleep", ["60"], {
    cwd: dir,
    detached: true,
    stdio: "ignore",
    env: seamEnv(seamId),
  });
  child.unref();
  const pid = child.pid;
  if (pid === undefined) throw new Error("sleep did not spawn");
  return { pid, release: trackSeamGroup(dir, pid, seamId) };
}

/** Polls `check` until it holds; throws naming `label` after the load-scaled wait. */
export async function waitForCondition(
  check: () => boolean,
  label: string,
): Promise<void> {
  const deadline = Date.now() + PROCESS_WAIT_MS;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}
