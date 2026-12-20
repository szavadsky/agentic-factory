/** Liveness, pid files and cleanup for tests that spawn a process tree. */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { childEnv } from "../../src/core/env.js";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { trackSeamGroup } from "../../src/core/seam-processes.js";
import { SPAWN_ALLOWANCE_MS } from "./host-latency.js";

/** Base wait scaled by the host spawn allowance on loaded Windows hosts. */
const PROCESS_WAIT_MS = 5_000 + SPAWN_ALLOWANCE_MS;

/** Single-quotes `value` as one shell word. */
function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** One fixture process proven by its native pid and the host start token. */
export interface OwnedProcess {
  pid: number;
  start: string;
}

export type OwnedProcessState = "owned" | "dead" | "replaced" | "unproven";

/** Polls the host until `pid` has a start token or proves gone. */
export async function waitForStartToken(
  pid: number,
  timeoutMs = 5_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const start = hostOs().processStartTime(pid);
    if (start !== undefined) return start;
    if (!hostOs().isProcessAlive(pid)) {
      throw new Error(
        `seam fixture: pid ${pid} exited before its start token was read`,
      );
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `seam fixture: host reported no start token for pid ${pid}`,
      );
    }
    await Bun.sleep(10);
  }
}

/** Reads a native-pid file and captures its live start token. */
export async function waitForOwnedPid(
  pidFile: string,
  timeoutMs = 5_000,
): Promise<OwnedProcess> {
  const deadline = Date.now() + timeoutMs;
  const pid = await waitForPid(pidFile, timeoutMs);
  const start = await waitForStartToken(
    pid,
    Math.max(1, deadline - Date.now()),
  );
  return { pid, start };
}

/** Classifies a recorded target from a fresh host read; a reused pid is not owned. */
export function ownedState(target: OwnedProcess): OwnedProcessState {
  const os = hostOs();
  if (!os.isProcessAlive(target.pid)) return "dead";
  const start = os.processStartTime(target.pid);
  if (start === undefined) return "unproven";
  return start === target.start ? "owned" : "replaced";
}

export interface OwnedResidual {
  pid: number;
  start: string;
  state: "owned" | "unproven";
}

function residual(target: OwnedProcess): OwnedResidual | undefined {
  const state = ownedState(target);
  if (state !== "owned" && state !== "unproven") return undefined;
  return { pid: target.pid, start: target.start, state };
}

/**
 * Polls until each recorded identity is gone (dead or replaced), returning the
 * exact targets that survive. A replaced pid is no longer the fixture.
 */
export async function waitOwnedDead(
  targets: readonly OwnedProcess[],
  timeoutMs = 10_000,
): Promise<OwnedResidual[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const alive: OwnedResidual[] = [];
    for (const target of targets) {
      const found = residual(target);
      if (found !== undefined) alive.push(found);
    }
    if (alive.length === 0 || Date.now() >= deadline) return alive;
    await Bun.sleep(10);
  }
}

/** Signals only targets a fresh read still proves are this fixture's processes. */
export function cleanupOwned(
  targets: readonly (OwnedProcess | undefined)[],
): void {
  for (const target of targets) {
    if (target === undefined) continue;
    if (ownedState(target) !== "owned") continue;
    hostOs().killGroup(target.pid, "SIGKILL");
  }
}

const DETACH = "perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'";

/**
 * Runs `command` in a new session on POSIX so a group kill cannot reach it.
 * Windows tree kills follow parent PIDs (`taskkill /T`), so an exec wrapper
 * would insert a dead parent and break the fixture's descendant chain.
 */
export function detachedCommand(command: string): string {
  return process.platform === "win32" ? command : `${DETACH} ${command}`;
}

/**
 * Shell command that starts a shell fixture that records its own native pid
 * (Git Bash winpid on Windows) and stays live for 120s.
 */
export function seamWorkerCommand(identityFile: string, cwd?: string): string {
  const prefix = cwd !== undefined ? `cd ${quoteShell(cwd)}; ` : "";
  const inner = `${prefix}${shellNativePidCommand(identityFile)}; sleep 120`;
  return `sh -c ${quoteShell(inner)}`;
}

/** POSIX sh snippet writing this shell's native pid (Git Bash winpid on Windows). */
export function shellNativePidCommand(file: string): string {
  const target = quoteShell(file);
  return `if [ -r /proc/$$/winpid ]; then cat /proc/$$/winpid > ${target}; else printf '%s\\n' "$$" > ${target}; fi`;
}

export interface OwnedLiveSeam {
  target: OwnedProcess;
  release: () => void;
}

/** A tracked live seam. */
export async function spawnOwnedLiveSeam(dir: string): Promise<OwnedLiveSeam> {
  const seamId = newSeamId();
  const child = spawn("sleep", ["120"], {
    cwd: dir,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: seamEnv(seamId),
  });
  const pid = child.pid;
  if (pid === undefined) {
    throw new Error("seam fixture: live seam worker did not spawn");
  }
  child.unref();
  const release = trackSeamGroup(dir, pid, seamId);
  let target: OwnedProcess | undefined;
  try {
    target = { pid, start: await waitForStartToken(pid, 10_000) };
    if (ownedState(target) !== "owned") {
      throw new Error(
        `seam fixture: live seam worker pid ${target.pid} is not live`,
      );
    }
    return { target, release };
  } catch (error) {
    release();
    cleanupOwned([target]);
    throw error;
  }
}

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
    windowsHide: true,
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
    windowsHide: true,
    env: seamEnv(seamId),
  });
  child.unref();
  const pid = child.pid;
  if (pid === undefined) throw new Error("sleep did not spawn");
  return { pid, release: trackSeamGroup(dir, pid, seamId) };
}

/**
 * Polls `check` until it holds; throws naming `label` after `timeoutMs`
 * (default five seconds).
 */
export async function waitForCondition(
  check: () => boolean,
  label: string,
  timeoutMs = PROCESS_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}
