/**
 * Live seam tracking and unresolved-cleanup records: which process groups
 * belong to live seams (and are therefore spared), and which ended seams
 * still owe a verified cleanup after a failed settlement read.
 */

import path from "node:path";
import { canonicalPath } from "./fs.js";
import type { CapturedGroup, SeamEntry } from "./types.js";

/** Live tracked seam groups; each entry is uniquely identified by reference. */
const activeSeams = new Set<SeamEntry>();

/**
 * A settlement read could not verify the process table. Tracking is already
 * released when this surfaces, and no group was killed from the failed read:
 * the named seam's cleanup is unresolved, not clean.
 */
export class SeamCleanupUnresolvedError extends Error {
  constructor(
    readonly seamId: string,
    readonly dir: string | undefined,
    readonly reason?: Error,
  ) {
    super(
      `seam cleanup unresolved for seam ${seamId}` +
        (dir === undefined ? "" : ` under ${dir}`) +
        `: process table unavailable or ownership unproven; no unproven group was signalled` +
        (reason === undefined
          ? ""
          : `; seam job cleanup failed: ${reason.message}`),
    );
    this.name = "SeamCleanupUnresolvedError";
  }
}

/**
 * Thrown when takeover cleanup of a dead launch's marked strays cannot verify
 * the process table: no stray was signalled and the prior marker stays for the
 * next claim.
 */
export class LaunchTakeoverUnresolvedError extends Error {
  constructor(launchId: string) {
    super(
      `launch takeover cleanup unresolved for launch ${launchId}: process table unavailable or ownership unproven; no unproven stray group was signalled`,
    );
    this.name = "LaunchTakeoverUnresolvedError";
  }
}

/** A seam whose settlement read failed (dir = tracked dir key). */
interface UnresolvedCleanup {
  dir: string;
  pgid: number | undefined;
  captured: readonly CapturedGroup[];
}

/** Settlements that failed on an unavailable table, by seam id. */
const unresolvedCleanups = new Map<string, UnresolvedCleanup>();

/** The live tracked entry for `seamId`, before its release callback runs. */
export function trackedEntryFor(seamId: string): SeamEntry | undefined {
  for (const entry of activeSeams) if (entry.seamId === seamId) return entry;
  return undefined;
}

/** Records a failed settlement for `seamId` until verified cleanup clears it. */
export function rememberUnresolved(
  seamId: string,
  dir: string,
  pgid: number | undefined,
  captured: readonly CapturedGroup[] = [],
): void {
  unresolvedCleanups.set(seamId, { dir, pgid, captured });
}

/** Clears a recorded failed settlement after verified cleanup. */
export function forgetUnresolved(seamId: string): void {
  unresolvedCleanups.delete(seamId);
}

/** Resolves a directory key consistently across symlinks and missing paths. */
export function dirKey(dir: string): string {
  try {
    return canonicalPath(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * Registers a live seam's process group under `dir`; `seamId` is the id its
 * children's marker carries. Returns an idempotent release callback that
 * removes this registration when the seam ends.
 */
export function trackSeamGroup(
  dir: string,
  pgid: number,
  seamId: string,
): () => void {
  if (pgid <= 1) return () => {};
  const entry: SeamEntry = { dir: dirKey(dir), pgid, seamId };
  activeSeams.add(entry);
  return () => {
    activeSeams.delete(entry);
  };
}

/** All currently tracked process group IDs across all live seams. */
export function liveTrackedPgids(): Set<number> {
  const pgids = new Set<number>();
  for (const entry of activeSeams) pgids.add(entry.pgid);
  return pgids;
}

/** Seam ids of all live tracked seams. */
export function liveSeamIds(): Set<string> {
  const ids = new Set<string>();
  for (const entry of activeSeams) ids.add(entry.seamId);
  return ids;
}

/** Tracked entries registered under `key`, removed from the registry. */
export function takeTrackedUnder(key: string): SeamEntry[] {
  const removed: SeamEntry[] = [];
  for (const entry of activeSeams) {
    if (entry.dir !== key) continue;
    removed.push(entry);
    activeSeams.delete(entry);
  }
  return removed;
}

/** Recorded failed settlements for `key`, in recorded order. */
export function unresolvedForDir(key: string): [string, UnresolvedCleanup][] {
  return Array.from(unresolvedCleanups.entries()).filter(
    ([, record]) => record.dir === key,
  );
}

/** Records removed entries as unresolved after a failed removal read. */
export function recordUnresolved(
  removed: readonly SeamEntry[],
  key: string,
  anchored: readonly CapturedGroup[] = [],
): void {
  for (const [seamId, record] of unresolvedCleanups) {
    if (record.dir !== key) continue;
    unresolvedCleanups.set(seamId, { ...record, captured: anchored });
  }
  for (const entry of removed) {
    const existing = unresolvedCleanups.get(entry.seamId);
    unresolvedCleanups.set(entry.seamId, {
      dir: key,
      pgid: existing?.pgid ?? entry.pgid,
      captured: anchored,
    });
  }
}
