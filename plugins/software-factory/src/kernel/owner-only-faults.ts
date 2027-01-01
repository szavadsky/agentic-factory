/**
 * Launch-scoped owner-only faults: conditions that stop all work, cannot be
 * cured by waiting, and only the operator can remove (a disk that stays full
 * after cleaning factory scratch, and every leg of a turn logged out). The
 * first fault ends the launch at once, resumably, with one message stating
 * what is wrong and what to do — never retried, never forwarded as a concern,
 * and never charged to a task.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRunLockFree } from "./lock.js";
import { removeTreeSync } from "../core/fs-retry.js";
import { hostOs } from "../core/os/index.js";
import { launchScratchRoot } from "../core/launch-scratch.js";
import { logger } from "../core/logger.js";
import { type ScratchLiveness, scratchVerdict } from "../core/scratch-owner.js";
import { errorMessage } from "../core/text.js";
import {
  DEFAULT_MIN_TMP_FREE_BYTES,
  tmpHeadroom,
} from "../core/tmp-headroom.js";
import { isLoggedOutText } from "../harness/fallback.js";
import type { Stop } from "../harness/types.js";
import type {
  DiskFullRecovery,
  OwnerOnlyFault,
} from "./owner-only-faults-types.js";
import type { KernelRuntime } from "./types.js";

export type {
  DiskFullRecovery,
  OwnerOnlyFault,
} from "./owner-only-faults-types.js";
export { isLoggedOutText };

/** Unambiguous OS/runtime full-disk diagnostics. */
const DISK_FULL_PATTERN =
  /\bENOSPC\b|no space left on device|not enough space on the disk/i;

interface OwnerOnlyState {
  fault?: OwnerOnlyFault;
  loggedOutLegs: Set<string>;
}

const statesByRuntime = new WeakMap<KernelRuntime, OwnerOnlyState>();

function ownerOnlyStateOf(runtime: KernelRuntime): OwnerOnlyState {
  let state = statesByRuntime.get(runtime);
  if (!state) {
    state = { loggedOutLegs: new Set() };
    statesByRuntime.set(runtime, state);
  }
  return state;
}

/** True when text contains an unambiguous OS/runtime full-disk error. */
export function isDiskFullText(text: string): boolean {
  return DISK_FULL_PATTERN.test(text);
}

/** True when a thrown value represents a full-disk (`ENOSPC`) failure. */
export function isDiskFullError(err: unknown): boolean {
  if (
    typeof err === "object" &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === "ENOSPC"
  ) {
    return true;
  }
  return isDiskFullText(errorMessage(err));
}

/** True when a turn stop is an auth failure whose details indicate the leg is logged out. */
export function isLoggedOutStop(
  stop: Stop | undefined,
): stop is { kind: "infra"; cause: "auth"; details?: string } {
  return (
    stop?.kind === "infra" &&
    stop.cause === "auth" &&
    isLoggedOutText(stop.details)
  );
}

/** The owner-only fault recorded for this launch, if any. */
export function ownerOnlyFault(
  runtime: KernelRuntime,
): OwnerOnlyFault | undefined {
  return statesByRuntime.get(runtime)?.fault;
}

/** True once an owner-only fault has been recorded for this launch. */
export function hasOwnerOnlyFault(runtime: KernelRuntime): boolean {
  return ownerOnlyFault(runtime) !== undefined;
}

/**
 * Records the launch's owner-only fault and emits exactly one operator message.
 * Subsequent faults keep the first fault and emit no duplicate message.
 */
export function recordOwnerOnlyFault(
  runtime: KernelRuntime,
  fault: Omit<OwnerOnlyFault, "at">,
): { fault: OwnerOnlyFault; notified: boolean } {
  const state = ownerOnlyStateOf(runtime);
  if (state.fault) return { fault: state.fault, notified: false };
  const stored: OwnerOnlyFault = {
    ...fault,
    at: (runtime.now ?? Date.now)(),
  };
  state.fault = stored;
  logger.error(`[factory] owner-only fault: ${stored.message}`);
  return { fault: stored, notified: true };
}

/** Carries the owner-only message as an unavailable infra stop. */
export function ownerOnlyFaultStop(fault: OwnerOnlyFault): {
  cause: "unavailable";
  details: string;
} {
  return { cause: "unavailable", details: fault.message };
}

/** Notes that one tier leg ended logged out during this launch. */
export function recordLegLoggedOut(runtime: KernelRuntime, key: string): void {
  ownerOnlyStateOf(runtime).loggedOutLegs.add(key);
}

/** Clears a tier leg's logged-out mark after a non-logged-out response. */
export function clearLegLoggedOut(runtime: KernelRuntime, key: string): void {
  statesByRuntime.get(runtime)?.loggedOutLegs.delete(key);
}

/** True when every supplied tier key is currently recorded as logged out. */
export function allLegsLoggedOut(
  runtime: KernelRuntime,
  tierKeys: readonly string[],
): boolean {
  if (tierKeys.length === 0) return false;
  const loggedOut = statesByRuntime.get(runtime)?.loggedOutLegs;
  if (!loggedOut) return false;
  return tierKeys.every((key) => loggedOut.has(key));
}

/** Records that every leg of an alias is logged out with one actionable message. */
export function recordAllLegsLoggedOut(
  runtime: KernelRuntime,
  alias: string,
  legs: readonly { harness: string; model: string }[],
  details?: string,
): OwnerOnlyFault {
  const legSummary = legs
    .map((leg) => `${leg.harness}/${leg.model}`)
    .join(", ");
  const harnesses = [...new Set(legs.map((leg) => leg.harness))].join(", ");
  const reason = details ? ` (${details})` : "";
  const message =
    `every leg for alias "${alias}" is logged out (${legSummary})${reason}. ` +
    `Log back in to ${harnesses}, then relaunch to resume.`;
  return recordOwnerOnlyFault(runtime, {
    kind: "auth-logged-out",
    target: alias,
    message,
  }).fault;
}

function removeFactoryScratchDir(dir: string, warn: boolean): boolean {
  try {
    removeTreeSync(dir);
    return true;
  } catch (err) {
    if (warn) {
      logger.warn(
        `[factory] could not remove factory scratch ${dir}: ${errorMessage(err)}`,
      );
    }
    return false;
  }
}

/**
 * Removes direct subdirectories under `root` whose ownership stamp proves the
 * owning process is gone. Active, foreign and uncertain directories are spared.
 */
export function reclaimAbandonedTempDirs(
  root: string,
  opts: { liveness?: ScratchLiveness; warn?: boolean } = {},
): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(root, entry.name);
    if (scratchVerdict(full, opts.liveness ?? hostOs()).verdict !== "abandoned")
      continue;
    if (removeFactoryScratchDir(full, opts.warn ?? true)) removed.push(full);
  }
  return removed;
}

function reclaimGoalLaunchScratch(
  goalScratchDir: string,
  activeRoot: string | undefined,
  warn: boolean,
): string[] {
  let launches: fs.Dirent[];
  try {
    launches = fs.readdirSync(goalScratchDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const launchEntry of launches) {
    if (!launchEntry.isDirectory()) continue;
    const full = path.join(goalScratchDir, launchEntry.name);
    if (activeRoot !== undefined && path.resolve(full) === activeRoot) {
      continue;
    }
    if (removeFactoryScratchDir(full, warn)) removed.push(full);
  }
  return removed;
}

/**
 * Removes stale per-launch scratch roots under
 * `<worktreeRoot>/.factory-runtime/scratch/`. The caller's active root is
 * spared; a goal's roots are removed when the caller holds that goal's lock
 * or its run lock is free.
 */
export function reclaimStaleLaunchScratchRoots(opts: {
  repoRoot: string;
  worktreeRoot: string;
  goal: string;
  activeRoot?: string;
  holdsGoalLock?: boolean;
  warn?: boolean;
}): string[] {
  const runtimeDir = path.join(opts.worktreeRoot, ".factory-runtime");
  const scratchParent = path.join(runtimeDir, "scratch");
  let goals: fs.Dirent[];
  try {
    goals = fs.readdirSync(scratchParent, { withFileTypes: true });
  } catch {
    return [];
  }
  const activeRoot =
    opts.activeRoot === undefined ? undefined : path.resolve(opts.activeRoot);
  const warn = opts.warn ?? true;
  return goals
    .filter((goalEntry) => {
      if (!goalEntry.isDirectory()) return false;
      const goal = goalEntry.name;
      return (
        (goal === opts.goal && opts.holdsGoalLock === true) ||
        isRunLockFree(opts.repoRoot, `goal-${goal}`, { runtimeDir }).free
      );
    })
    .flatMap((goalEntry) =>
      reclaimGoalLaunchScratch(
        path.join(scratchParent, goalEntry.name),
        activeRoot,
        warn,
      ),
    );
}

/**
 * Checks tmp headroom and, when it is blocked, reclaims abandoned factory
 * temp dirs and stale launch scratch roots before checking again. An
 * uncertain check is returned as-is without reclaiming.
 */
export function reclaimScratchForLaunchHeadroom(opts: {
  tmpdir: string;
  minFreeBytes: number;
  repoRoot: string;
  worktreeRoot: string;
  goal: string;
}): ReturnType<typeof tmpHeadroom> {
  const statfs = fs.statfsSync;
  const headroom = tmpHeadroom(opts.tmpdir, statfs, opts.minFreeBytes);
  if (headroom.status !== "blocked") return headroom;
  const removed = [
    ...reclaimAbandonedTempDirs(opts.tmpdir, { warn: false }),
    ...reclaimStaleLaunchScratchRoots({
      repoRoot: opts.repoRoot,
      worktreeRoot: opts.worktreeRoot,
      goal: opts.goal,
      warn: false,
    }),
  ];
  return removed.length > 0
    ? tmpHeadroom(opts.tmpdir, statfs, opts.minFreeBytes)
    : headroom;
}

function reclaimStaleLaunchScratch(runtime: KernelRuntime): string[] {
  if (!runtime.paths.worktreeRoot) return [];
  return reclaimStaleLaunchScratchRoots({
    repoRoot: runtime.target?.root ?? runtime.paths.repoRoot,
    worktreeRoot: runtime.paths.worktreeRoot,
    goal: path.basename(runtime.paths.goalDir),
    activeRoot: launchScratchRoot(),
    holdsGoalLock: true,
  });
}

/**
 * Cleans factory-owned scratch that no live process owns: abandoned stamped
 * temp dirs under `tmpdir` and the active launch scratch root, plus dead
 * launch scratch roots under `.factory-runtime/scratch/`.
 */
export function reclaimFactoryScratch(
  runtime: KernelRuntime,
  opts: { tmpdir?: string; liveness?: ScratchLiveness } = {},
): string[] {
  const tmpdir = opts.tmpdir ?? os.tmpdir();
  const tempRoots = [tmpdir];
  if (opts.tmpdir === undefined) {
    const activeScratch = launchScratchRoot();
    if (path.resolve(activeScratch) !== path.resolve(tmpdir)) {
      tempRoots.push(activeScratch);
    }
  }
  const removed: string[] = [];
  for (const root of tempRoots) {
    removed.push(
      ...reclaimAbandonedTempDirs(root, { liveness: opts.liveness }),
    );
  }
  removed.push(...reclaimStaleLaunchScratch(runtime));
  return removed;
}

function uniqueCheckPaths(
  tmpdir: string,
  runtime: KernelRuntime,
  extras: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const candidates = [tmpdir, runtime.paths?.worktreeRoot, ...(extras ?? [])];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    if (resolved !== path.resolve(tmpdir) && !fs.existsSync(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

/**
 * Handles a full-disk fault: reclaims factory scratch first, then verifies
 * filesystem headroom. If headroom is restored by cleanup, returns `recovered`
 * so dispatch continues; otherwise records the launch-scoped owner-only fault
 * with one message naming what is wrong and what to do. An uncertain headroom
 * check only logs a warning and moves on instead of recording a fault.
 */
export function handleDiskFullFault(
  runtime: KernelRuntime,
  opts: {
    paths?: readonly string[];
    tmpdir?: string;
    minFreeBytes?: number;
    statfs?: (target: string) => ReturnType<typeof fs.statfsSync>;
    liveness?: ScratchLiveness;
  } = {},
): DiskFullRecovery {
  const existing = ownerOnlyFault(runtime);
  if (existing?.kind === "disk-full") {
    return { recovered: false, fault: existing, removed: [] };
  }
  const tmpdir = opts.tmpdir ?? os.tmpdir();
  const minFreeBytes =
    opts.minFreeBytes ??
    runtime.limits.minTmpFreeBytes ??
    DEFAULT_MIN_TMP_FREE_BYTES;
  const statfs = opts.statfs ?? fs.statfsSync;
  const removed = reclaimFactoryScratch(runtime, {
    tmpdir,
    liveness: opts.liveness,
  });
  const checkPaths = uniqueCheckPaths(tmpdir, runtime, opts.paths);
  for (const target of checkPaths) {
    const headroom = tmpHeadroom(target, statfs, minFreeBytes);
    if (headroom.status === "uncertain") {
      logger.warn(
        `[factory] could not verify disk headroom at "${target}" (${headroom.warning}); continuing`,
      );
      continue;
    }
    if (headroom.status === "blocked") {
      const cleanedNote =
        removed.length > 0
          ? `after cleaning ${removed.length} factory scratch dir(s)`
          : "no reclaimable factory scratch was found";
      const message =
        `disk is full at "${target}" (${cleanedNote}: ${headroom.cause}). ` +
        `Free disk space on "${target}" by removing non-factory files, then relaunch to resume.`;
      const { fault } = recordOwnerOnlyFault(runtime, {
        kind: "disk-full",
        target,
        message,
      });
      return { recovered: false, fault, removed };
    }
  }
  if (removed.length > 0) {
    logger.info(
      `[factory] reclaimed ${removed.length} factory scratch dir(s) after full-disk fault; continuing`,
    );
    return { recovered: true, removed };
  }
  return { recovered: false, removed };
}
