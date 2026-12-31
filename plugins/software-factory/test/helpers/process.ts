/** Liveness, pid files and cleanup for tests that spawn a process tree. */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { childEnv } from "../../src/core/env.js";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { trackSeamGroup } from "../../src/core/seam-processes.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { scaledWaitMs, spawnAllowanceMs } from "./host-latency.js";

/** Base wait scaled by measured host speed plus the spawn allowance. */
function processWaitMs(): number {
  return scaledWaitMs(5_000) + spawnAllowanceMs();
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
  timeoutMs = scaledWaitMs(5_000),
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
  timeoutMs = scaledWaitMs(5_000),
): Promise<OwnedProcess> {
  const deadline = Date.now() + timeoutMs;
  const pid = await waitForPid(pidFile, timeoutMs);
  const start = await waitForStartToken(
    pid,
    Math.max(1, deadline - Date.now()),
  );
  return { pid, start };
}

/**
 * Polls for a JSON `{pid, start}` identity file written while the fixture was
 * live; throws on timeout or when the identity is malformed.
 */
export async function waitForOwnedIdentity(
  identityFile: string,
  timeoutMs = scaledWaitMs(5_000),
): Promise<OwnedProcess> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let text: string | undefined;
    try {
      text = fs.readFileSync(identityFile, "utf8");
    } catch {
      text = undefined;
    }
    if (text !== undefined && text.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(
          `seam fixture: malformed owned identity in ${identityFile}`,
        );
      }
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        !("pid" in parsed) ||
        !("start" in parsed)
      ) {
        throw new Error(
          `seam fixture: malformed owned identity in ${identityFile}`,
        );
      }
      const { pid, start } = parsed as { pid: unknown; start: unknown };
      if (
        typeof pid !== "number" ||
        !Number.isInteger(pid) ||
        pid <= 0 ||
        typeof start !== "string" ||
        start.length === 0
      ) {
        throw new Error(
          `seam fixture: malformed owned identity in ${identityFile}`,
        );
      }
      return { pid, start };
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `seam fixture: timed out waiting for owned identity in ${identityFile}`,
      );
    }
    await Bun.sleep(10);
  }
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
  timeoutMs = scaledWaitMs(10_000),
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

/** Options for a detached native sleeper spawned via `process.execPath`. */
export interface NativeSleeperOptions {
  cwd?: string;
  env?: Record<string, string>;
  lifetimeMs?: number;
}

/**
 * Spawns a detached, unref'd native sleeper (`process.execPath -e`) and
 * returns its pid, which is also its group id. A POSIX `sleep` via Git Bash
 * reports an MSYS pid the Windows process table cannot observe, so this
 * uses the native executable instead. The sleeper exits on its own after
 * `lifetimeMs` (default scaled 120_000).
 */
export function spawnNativeSleeper(options: NativeSleeperOptions = {}): number {
  const lifetimeMs = options.lifetimeMs ?? scaledWaitMs(120_000);
  const child = spawn(
    process.execPath,
    ["-e", `setTimeout(() => {}, ${Math.max(0, Math.floor(lifetimeMs))});`],
    {
      cwd: options.cwd,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: options.env,
    },
  );
  child.unref();
  if (child.pid === undefined) throw new Error("sleeper did not spawn");
  return child.pid;
}

/**
 * Spawns a native sleeper and proves it by its native pid and host start
 * token; on any failure the pid is killed and the error is rethrown.
 */
export async function spawnObservedSleeper(
  options: NativeSleeperOptions = {},
): Promise<OwnedProcess> {
  const pid = spawnNativeSleeper(options);
  try {
    const start = await waitForStartToken(pid, scaledWaitMs(10_000));
    const target: OwnedProcess = { pid, start };
    if (ownedState(target) !== "owned") {
      throw new Error(`seam fixture: sleeper pid ${pid} is not live`);
    }
    return target;
  } catch (error) {
    killPids([pid]);
    throw error;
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
 * (Git Bash winpid on Windows) and stays live for a scaled 120s.
 */
export function seamWorkerCommand(identityFile: string, cwd?: string): string {
  const prefix = cwd !== undefined ? `cd ${shellQuote(cwd)}; ` : "";
  const inner = `${prefix}${shellNativePidCommand(identityFile)}; sleep ${Math.ceil(scaledWaitMs(120_000) / 1000)}`;
  return `sh -c ${shellQuote(inner)}`;
}

/** POSIX sh snippet writing this shell's native pid (Git Bash winpid on Windows). */
export function shellNativePidCommand(file: string): string {
  const target = shellQuote(file);
  return `if [ -r /proc/$$/winpid ]; then cat /proc/$$/winpid > ${target}; else printf '%s\\n' "$$" > ${target}; fi`;
}

export interface OwnedLiveSeam {
  target: OwnedProcess;
  release: () => void;
}

/** A tracked live seam. */
export async function spawnOwnedLiveSeam(dir: string): Promise<OwnedLiveSeam> {
  const seamId = newSeamId();
  const pid = spawnNativeSleeper({
    cwd: dir,
    env: seamEnv(seamId),
  });
  const release = trackSeamGroup(dir, pid, seamId);
  let target: OwnedProcess | undefined;
  try {
    target = {
      pid,
      start: await waitForStartToken(pid, scaledWaitMs(10_000)),
    };
    if (ownedState(target) !== "owned") {
      throw new Error(
        `seam fixture: live seam worker pid ${target.pid} is not live`,
      );
    }
    return { target, release };
  } catch (error) {
    release();
    cleanupOwned([target]);
    if (target === undefined) killPids([pid]);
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
  timeoutMs = processWaitMs(),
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
  timeoutMs = scaledWaitMs(30_000) + spawnAllowanceMs(),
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
  timeoutMs = scaledWaitMs(30_000) + spawnAllowanceMs(),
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
 * A detached, unref'd native sleeper; returns its pid, which is also its
 * group id.
 */
export function spawnSleepGroup(
  options: string | { cwd?: string; env?: Record<string, string> } = {},
): number {
  const cwd = typeof options === "string" ? options : options.cwd;
  const env = typeof options === "string" ? undefined : options.env;
  return spawnNativeSleeper({ cwd, env, lifetimeMs: 30_000 });
}

/** A tracked live native-sleeper seam under `dir`; `release` ends its registration. */
export function spawnLiveSeam(dir: string): {
  pid: number;
  release: () => void;
} {
  const seamId = newSeamId();
  // 60s outlasts a Windows turn teardown measured at 14.7s in
  // harness-exit-lifecycle (the 10s sleeper expired before its live-seam assertion).
  const pid = spawnNativeSleeper({
    cwd: dir,
    env: seamEnv(seamId),
    lifetimeMs: 60_000,
  });
  return { pid, release: trackSeamGroup(dir, pid, seamId) };
}

/**
 * Polls `check` until it holds; throws naming `label` after `timeoutMs`
 * (defaults to a five-second base scaled by measured host speed).
 */
export async function waitForCondition(
  check: () => boolean,
  label: string,
  timeoutMs = processWaitMs(),
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}
