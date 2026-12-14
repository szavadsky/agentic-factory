/**
 * Child process-group registry used by signal handling and the process runner.
 *
 * A registration carries the leader's start token and lives only until its
 * owner observes the leader's exit, never until the child's stdio closes: an
 * exited pid may already name another process, and a delayed numeric signal
 * must not reach it.
 */

import { hostOs } from "./os/index.js";
import { captureSeamTree } from "./seam-processes.js";
import { appendLaunchLedger } from "./launch-ledger.js";

/** Registered leader pid and the start token its group was claimed under. */
const activeChildGroups = new Map<number, string | undefined>();

/** A signal target: its pid or group id and the start token it was claimed under. */
type GroupTarget = [number, string | undefined];

/** The identity token a later signal to `pid` must still match. */
export function captureGroupIdentity(pid: number): string | undefined {
  return pid > 0 ? hostOs().processStartTime(pid) : undefined;
}

/**
 * Whether a numeric signal to `pid` is still authorized: the token captured
 * when the group was claimed must be defined and still name the same process.
 * A missing or mismatched token never authorizes the signal.
 */
export function maySignalGroup(
  pid: number,
  token: string | undefined,
): boolean {
  return token !== undefined && hostOs().processStartTime(pid) === token;
}

/**
 * Registers an active child process group PID and returns the start token that
 * later signals must match. The owner must call `unregisterChildGroup` from the
 * child's `exit` event, not its `close` event.
 */
export function registerChildGroup(pid: number): string | undefined {
  if (pid <= 0) return undefined;
  const startTime = captureGroupIdentity(pid);
  activeChildGroups.set(pid, startTime);
  appendLaunchLedger(pid, startTime);
  return startTime;
}

/**
 * Unregisters a child process group PID once its leader's exit is observed.
 * When `token` is defined, a stale exit/close callback cannot unregister a
 * replacement claim under a reused pid: deletion happens only if the stored
 * token still matches.
 */
export function unregisterChildGroup(
  pid: number,
  token?: string | undefined,
): void {
  if (token !== undefined) {
    deleteIfTokenMatches(pid, token);
  } else {
    activeChildGroups.delete(pid);
  }
}

/** Deletes the registration only when its stored token equals `token`. */
function deleteIfTokenMatches(pid: number, token: string | undefined): void {
  if (activeChildGroups.get(pid) === token) activeChildGroups.delete(pid);
}

/**
 * Whether a child process group still has a live member. `EPERM` means the
 * group exists but belongs to another user; only `ESRCH` proves it is gone.
 */
export function isChildGroupAlive(pid: number): boolean {
  return pid > 0 && hostOs().isGroupAlive(pid);
}

/**
 * Terminates a single child process group by PID (SIGTERM then SIGKILL).
 * Ensures it NEVER kills the factory's own process group (requires pid > 0).
 */
function terminateChildGroup(
  pid: number,
  signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
): void {
  hostOs().killGroup(pid, signal);
}

/** Groups in the registered trees that have no registration of their own. */
function extraTargets(entries: GroupTarget[]): GroupTarget[] {
  const extra = new Set<number>();
  for (const [pid, token] of entries) {
    if (!maySignalGroup(pid, token)) continue;
    for (const group of captureSeamTree(pid)) {
      if (!activeChildGroups.has(group)) extra.add(group);
    }
  }
  return Array.from(extra, (group) => [group, captureGroupIdentity(group)]);
}

/** SIGTERM every live target whose claimed identity still holds. */
function signalOwned(targets: GroupTarget[], signal: "SIGTERM"): void {
  for (const [pid, token] of targets) {
    if (maySignalGroup(pid, token)) terminateChildGroup(pid, signal);
  }
}

/** SIGTERM the still-owned registrations, retiring those whose identity lapsed. */
function signalRegistered(entries: GroupTarget[]): void {
  for (const [pid, token] of entries) {
    if (!maySignalGroup(pid, token)) {
      deleteIfTokenMatches(pid, token);
      continue;
    }
    terminateChildGroup(pid, "SIGTERM");
  }
}

/** SIGKILL the registrations that survived the grace still carrying their token. */
function killRegisteredSurvivors(entries: GroupTarget[]): void {
  for (const [pid, token] of entries) {
    if (!activeChildGroups.has(pid)) continue;
    if (!maySignalGroup(pid, token)) {
      deleteIfTokenMatches(pid, token);
      continue;
    }
    terminateChildGroup(pid, "SIGKILL");
    deleteIfTokenMatches(pid, token);
  }
}

/** SIGKILL the still-owned extra groups that survived the grace. */
function killExtraSurvivors(targets: GroupTarget[]): void {
  for (const [group, token] of targets) {
    if (!maySignalGroup(group, token)) continue;
    if (isChildGroupAlive(group)) terminateChildGroup(group, "SIGKILL");
  }
}

/**
 * Terminates all registered child process groups (SIGTERM followed by SIGKILL
 * after the grace period). Every signal is sent only while the pid still
 * carries the start token captured at registration; an exit observed during
 * the grace retires the registration and spares any reuser of its pid.
 */
export async function terminateAllChildGroups(graceMs = 500): Promise<void> {
  const entries: GroupTarget[] = Array.from(activeChildGroups.entries());
  if (entries.length === 0) return;

  const extras = extraTargets(entries);
  signalRegistered(entries);
  signalOwned(extras, "SIGTERM");

  if (graceMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, graceMs));
  }

  killRegisteredSurvivors(entries);
  killExtraSurvivors(extras);
}
