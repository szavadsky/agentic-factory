/**
 * Child process-group registry used by signal handling and the process runner.
 *
 * A registration is a claim object, distinct from the optional OS start token
 * it carries: a delayed exit, close or liveness callback retires only the claim
 * it was handed, never a newer claim under a reused pid, and a claim carrying
 * no token still retires when its owner observes the leader's exit. A signal
 * needs the token, so missing proof never authorizes one. Signals to captured
 * descendants use the identity their tree snapshot observed, never a later
 * lookup by number.
 */

import { hostOs, type Os } from "./os/index.js";
import { captureSeamTreeGroups } from "./seam-capture.js";
import { identityKey } from "./seam-proof.js";
import {
  appendLaunchLedger,
  removeLaunchLedgerEntry,
} from "./launch-ledger.js";
import type { CapturedGroup, ChildGroupClaim } from "./types.js";

/** The latest claim registered for each leader pid. */
const activeChildGroups = new Map<number, ChildGroupClaim>();

/** The identity token a later signal to `pid` must still match. */
function captureGroupIdentity(pid: number, os: Os): string | undefined {
  return pid > 0 ? os.processStartTime(pid) : undefined;
}

/**
 * Whether a numeric signal to `pid` is still authorized: the token captured
 * when the group was claimed must be defined and still name the same process.
 * A missing or mismatched token never authorizes the signal.
 */
export function maySignalGroup(
  pid: number,
  token: string | undefined,
  os: Os = hostOs(),
): boolean {
  return token !== undefined && os.processStartTime(pid) === token;
}

/** Whether `claim`'s group is still the one its owner registered. */
export function maySignalClaim(
  claim: ChildGroupClaim | undefined,
  os: Os = hostOs(),
): boolean {
  return claim !== undefined && maySignalGroup(claim.pid, claim.token, os);
}

/**
 * Registers an active child process group PID and returns its claim. The start
 * token is optional; the claim is not. The owner must call
 * `unregisterChildGroup` with the returned claim from the child's `exit`
 * event, not its `close` event.
 */
export function registerChildGroup(
  pid: number,
  os: Os = hostOs(),
): ChildGroupClaim | undefined {
  if (pid <= 0) return undefined;
  const claim: ChildGroupClaim = { pid, token: captureGroupIdentity(pid, os) };
  activeChildGroups.set(pid, claim);
  appendLaunchLedger(pid, claim.token);
  return claim;
}

/** Deletes the claim only while it is still the one registered for its pid. */
function retire(claim: ChildGroupClaim): void {
  if (activeChildGroups.get(claim.pid) === claim) {
    activeChildGroups.delete(claim.pid);
  }
}

/**
 * Retires a registration once its owner observes the leader's exit. Only the
 * handed-in claim is retired, so a stale exit, close or liveness callback
 * cannot remove a replacement registered under the reused pid — even when the
 * stale claim carried no start token. When the handed-in claim is still the
 * registered one, its launch-ledger entry is also removed, so the ledger
 * stays O(live children).
 */
export function unregisterChildGroup(claim: ChildGroupClaim | undefined): void {
  if (claim === undefined) return;
  if (activeChildGroups.get(claim.pid) === claim) {
    retire(claim);
    removeLaunchLedgerEntry(claim.pid);
  }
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

/** The current start instant of one pid, read from a single fresh table per sweep. */
type StartAtLookup = (pid: number) => number | undefined;

/** A lazy process-table read for the captured groups that need a start instant. */
function startAtLookup(): StartAtLookup {
  let starts: Map<number, number> | undefined;
  return (pid) => {
    if (starts === undefined) {
      starts = new Map<number, number>();
      for (const proc of hostOs().processes() ?? []) {
        if (proc.startedAt !== undefined) starts.set(proc.pid, proc.startedAt);
      }
    }
    return starts.get(pid);
  };
}

/**
 * Whether a captured group still carries the identity its tree snapshot
 * observed: the identity names the member pid it was captured from, and a
 * captured start instant for that pid must still name the same process in a
 * fresh table, and a captured token for that pid must still match. Absent
 * proof never authorizes a signal.
 */
function maySignalCaptured(
  group: CapturedGroup,
  startAt: StartAtLookup,
): boolean {
  const identity = group.identity;
  if (identity === undefined) return false;
  if ("startedAt" in identity) {
    return startAt(identity.pid) === identity.startedAt;
  }
  return maySignalGroup(identity.pid, identity.token);
}

/**
 * Groups in the registered trees that have no claim of their own. Every
 * captured identity per pgid is kept (deduped by pgid and identity), so a
 * surviving member anchor can still authorize a signal even if another
 * captured identity for the same pgid has lapsed.
 */
function extraTargets(claims: readonly ChildGroupClaim[]): CapturedGroup[] {
  const extra = new Map<string, CapturedGroup>();
  for (const claim of claims) {
    if (!maySignalClaim(claim)) continue;
    for (const group of captureSeamTreeGroups(claim.pid)) {
      if (activeChildGroups.has(group.pgid)) continue;
      const key = `${group.pgid}:${group.identity === undefined ? "none" : identityKey(group.identity)}`;
      if (!extra.has(key)) extra.set(key, group);
    }
  }
  return Array.from(extra.values());
}

/** SIGTERM every captured group whose captured identity still holds. */
function signalOwned(groups: readonly CapturedGroup[]): void {
  const startAt = startAtLookup();
  const signalled = new Set<number>();
  for (const group of groups) {
    if (signalled.has(group.pgid)) continue;
    if (maySignalCaptured(group, startAt)) {
      signalled.add(group.pgid);
      terminateChildGroup(group.pgid, "SIGTERM");
    }
  }
}

/** SIGTERM the still-owned claims, retiring those whose identity lapsed. */
function signalRegistered(claims: readonly ChildGroupClaim[]): void {
  for (const claim of claims) {
    if (!maySignalClaim(claim)) {
      retire(claim);
      continue;
    }
    terminateChildGroup(claim.pid, "SIGTERM");
  }
}

/** SIGKILL the claims that survived the grace and are still the registered ones. */
function killRegisteredSurvivors(claims: readonly ChildGroupClaim[]): void {
  for (const claim of claims) {
    if (activeChildGroups.get(claim.pid) !== claim) continue;
    if (!maySignalClaim(claim)) {
      retire(claim);
      continue;
    }
    terminateChildGroup(claim.pid, "SIGKILL");
    retire(claim);
  }
}

/** SIGKILL the still-owned captured groups that survived the grace. */
function killExtraSurvivors(groups: readonly CapturedGroup[]): void {
  const startAt = startAtLookup();
  const signalled = new Set<number>();
  for (const group of groups) {
    if (signalled.has(group.pgid)) continue;
    if (!maySignalCaptured(group, startAt)) continue;
    if (isChildGroupAlive(group.pgid)) {
      signalled.add(group.pgid);
      terminateChildGroup(group.pgid, "SIGKILL");
    }
  }
}

/**
 * Terminates all registered child process groups (SIGTERM followed by SIGKILL
 * after the grace period). Every signal is sent only while the pid still
 * carries the start token captured at registration, and every captured
 * descendant only while a fresh read proves the start its capture observed; an
 * exit observed during the grace retires the registration and spares any
 * reuser of its pid.
 */
export async function terminateAllChildGroups(graceMs = 500): Promise<void> {
  const claims: ChildGroupClaim[] = Array.from(activeChildGroups.values());
  if (claims.length === 0) return;

  const extras = extraTargets(claims);
  signalRegistered(claims);
  signalOwned(extras);

  if (graceMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, graceMs));
  }

  killRegisteredSurvivors(claims);
  killExtraSurvivors(extras);
}
