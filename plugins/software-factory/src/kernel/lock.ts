import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claimLock,
  type HeldLock,
  holderGone,
  type LockContent,
  processIdentity,
  releaseLock,
} from "@osdlc/file-lock";
import { isJsonObject } from "../core/json.js";
import { logger } from "../core/logger.js";
import { writeTextSync } from "../core/atomic-write.js";
import { hostOs } from "../core/os/index.js";
import { generateLaunchId, setLaunchId } from "../core/seam-marker.js";
import { errorMessage } from "../core/text.js";
import {
  clearLaunchLedger,
  detachLaunchLedger,
  launchLedgerPathForLock,
  reapLaunchLedger,
  setLaunchLedgerPath,
} from "../core/launch-ledger.js";
// Import from the subpath, not the config barrel: the barrel drags the whole
// config graph (run/manifest/repos loaders and their schemas) into every
// process importing the lock, while the subpath keeps only what repositoryId needs.
import { repositoryId } from "./config/paths.js";
import type {
  AcquireRunLockOptions,
  GoalLockProbe,
  LockData,
  RunLockHandle,
} from "./lock-types.js";

export type {
  AcquireRunLockOptions,
  GoalLockProbe,
  LockData,
  RunLockHandle,
} from "./lock-types.js";

const CORRUPT_LOCK_GRACE_MS = 5_000;

/**
 * Resolves the runtime directory outside the main repository checkout (§2, §7).
 * Uses `worktreeRoot` when it is outside the checkout; when omitted, it defaults
 * to the sibling `wt-<repository name>`; a root at or inside the checkout is
 * relocated to that sibling. The result is `<worktree root>/.factory-runtime`.
 */
export function resolveRuntimeDir(
  repoRoot: string,
  worktreeRoot?: string,
): string {
  let resolvedWorktreeRoot = path.resolve(
    repoRoot,
    worktreeRoot ?? `../wt-${path.basename(repoRoot)}`,
  );
  if (
    resolvedWorktreeRoot === repoRoot ||
    resolvedWorktreeRoot.startsWith(repoRoot + path.sep)
  ) {
    resolvedWorktreeRoot = path.resolve(
      repoRoot,
      "..",
      `wt-${path.basename(repoRoot)}`,
    );
  }
  return path.join(resolvedWorktreeRoot, ".factory-runtime");
}

/**
 * Computes the path to the run lock file for a task (§2).
 * Placed in `{runtimeDir}/locks/{repo id}/{task}.lock` outside the main
 * checkout, so two repositories sharing a runtime dir never share a lock.
 */
export function getRunLockPath(
  repoRoot: string,
  task: string,
  opts?: { runtimeDir?: string; worktreeRoot?: string },
): string {
  const runtimeDir =
    opts?.runtimeDir ?? resolveRuntimeDir(repoRoot, opts?.worktreeRoot);
  return path.join(runtimeDir, "locks", repositoryId(repoRoot), `${task}.lock`);
}

/** The host start-time probe in epoch ms, the same source the lock records on Windows. */
function hostStartTimeMs(pid: number): number | null {
  const token = hostOs().processStartTime(pid);
  if (token === undefined) return null;
  const ms = Date.parse(token);
  return Number.isNaN(ms) ? null : ms;
}

const isHolderGone = holderGone<Partial<LockData>>(
  (content) => [
    {
      pid: content.pid,
      startedAt: content.startedAt ?? undefined,
    },
  ],
  {
    alive: (pid) => hostOs().isProcessAlive(pid),
    ...(hostOs().platform === "windows" ? { startedAt: hostStartTimeMs } : {}),
  },
);

function isOtherHostLock(content: Partial<LockData>): boolean {
  return (
    typeof content.host === "string" &&
    content.host.length > 0 &&
    content.host !== os.hostname()
  );
}

/** Whether a held lock belongs to no live holder on this host and may be taken over. */
function isHeldLockStale(held: HeldLock<Partial<LockData>>): boolean {
  if (held.content === null) {
    // Unparseable lock file: treat a brand-new file as pending creation.
    return Date.now() - held.mtimeMs >= CORRUPT_LOCK_GRACE_MS;
  }
  if (isOtherHostLock(held.content)) {
    return false;
  }
  return isHolderGone(held);
}

function parseLockObject(raw: string): LockContent<Partial<LockData>> | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!isJsonObject(value)) {
      return null;
    }
    return value as LockContent<Partial<LockData>>;
  } catch {
    return null;
  }
}

function stripToken(
  content: LockContent<Partial<LockData>> | null,
): LockData | undefined {
  if (!content) return undefined;
  const { token: _token, ...rest } = content;
  return rest as LockData;
}

/**
 * Checks whether the run lock for a task is free.
 */
export function isRunLockFree(
  repoRoot: string,
  task: string,
  opts?: { runtimeDir?: string; worktreeRoot?: string },
): { free: boolean; lockInfo?: LockData } {
  const lockPath = getRunLockPath(repoRoot, task, opts);
  try {
    const stat = fs.lstatSync(lockPath);
    if (!stat.isFile()) {
      return { free: false };
    }
    const raw = fs.readFileSync(lockPath, "utf8");
    const content = parseLockObject(raw);
    if (content === null) {
      return { free: true };
    }
    const lockInfo = stripToken(content);
    const free = isHeldLockStale({ content, mtimeMs: stat.mtimeMs, raw });
    return { free, lockInfo };
  } catch {
    return { free: true };
  }
}

/**
 * Probes the run lock for a goal.
 */
export function readGoalLock(
  repoRoot: string,
  goal: string,
  worktreeRoot: string,
): GoalLockProbe {
  return isRunLockFree(repoRoot, `goal-${goal}`, {
    runtimeDir: path.join(worktreeRoot, ".factory-runtime"),
  });
}

/** Reports a takeover when one occurred. */
function recordTakeover(
  opts: AcquireRunLockOptions | undefined,
  task: string,
  previousLock: LockData | undefined,
  payload: LockData,
): void {
  logger.warn(
    `[factory lock] Stale run lock for task "${task}" (PID ${previousLock?.pid ?? "unknown"} on host ${previousLock?.host ?? "unknown"}) taken over by PID ${process.pid}`,
  );
  if (opts?.onTakeover) {
    opts.onTakeover({ previousLock, newLock: payload });
  }
}

/**
 * The prior ledger's bytes, or undefined when absent or unreadable. An
 * unreadable ledger is left for `reapLaunchLedger` to report and stays as is.
 */
function snapshotLedgerRaw(ledgerPath: string): string | undefined {
  try {
    return fs.readFileSync(ledgerPath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Replaces this claim's lock with the prior stale lock content while it still
 * holds `token`, so a failed claim leaves the prior launch marker in place for
 * the next claimant. Returns false when the lock is no longer ours or the
 * replacement failed.
 */
function restoreHeldLock(
  lockPath: string,
  token: string,
  raw: string,
): boolean {
  let current: LockContent<Partial<LockData>> | null;
  try {
    current = parseLockObject(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return false;
  }
  if (current?.token !== token) return false;
  try {
    writeTextSync(lockPath, raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Attempts to acquire the exclusive run lock for a task (§2).
 * Uses `@osdlc/file-lock` with process-start identity and race-safe stale takeover.
 * Returns a handle with `release()` on success, or `null` if held by a live process.
 * Prior-launch recovery (the preserved ledger and stale takeover marker) must
 * finish before the claim is usable: an unreadable ledger or unavailable
 * required snapshot releases the claim, preserves the prior ledger and launch
 * marker, and throws the visible cause so the next claim retries recovery.
 */
export function acquireRunLock(
  repoRoot: string,
  task: string,
  opts?: AcquireRunLockOptions,
): RunLockHandle | null {
  const lockPath = getRunLockPath(repoRoot, task, opts);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const startedAt =
    processIdentity(process.pid) ??
    hostOs().processStartTime(process.pid) ??
    null;
  const launchId = generateLaunchId();
  const payload: LockData = {
    pid: process.pid,
    host: os.hostname(),
    start: new Date().toISOString(),
    launchId,
    ...(startedAt !== null ? { startedAt } : {}),
  };

  let tookOver = false;
  let previousLock: LockData | undefined;
  let previousRaw: string | undefined;
  const claim = claimLock<Partial<LockData>>(lockPath, payload, {
    isStale: (held) => {
      const stale = isHeldLockStale(held);
      if (stale) {
        tookOver = true;
        previousLock = stripToken(held.content);
        previousRaw = held.raw;
      }
      return stale;
    },
  });

  if (!claim.ok) {
    return null;
  }

  const ledgerPath = launchLedgerPathForLock(lockPath);
  const previousLaunchId =
    typeof previousLock?.launchId === "string" &&
    previousLock.launchId.length > 0
      ? previousLock.launchId
      : undefined;
  const handle = createRunLockHandle(
    lockPath,
    claim.token,
    tookOver,
    ledgerPath,
    previousLaunchId,
    {
      ...(previousLaunchId !== undefined && previousRaw !== undefined
        ? { priorLockRaw: previousRaw }
        : {}),
      priorLedgerRaw: snapshotLedgerRaw(ledgerPath),
    },
  );
  try {
    reapLaunchLedger(lockPath);
    setLaunchLedgerPath(ledgerPath);
    setLaunchId(launchId);
    if (tookOver) {
      recordTakeover(opts, task, previousLock, payload);
    }
    return handle;
  } catch (error) {
    handle.releasePreservingPrior();
    throw error;
  }
}

interface PriorState {
  priorLockRaw?: string;
  priorLedgerRaw?: string;
}

function createRunLockHandle(
  lockPath: string,
  token: string,
  tookOver: boolean,
  ledgerPath: string,
  previousLaunchId: string | undefined,
  prior: PriorState,
): RunLockHandle {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      releaseLock(lockPath, token);
    } catch {
      // ignore
    }
    clearLaunchLedger(ledgerPath);
    detachLaunchLedger(ledgerPath);
  };
  const releasePreservingPrior = () => {
    if (released) return;
    released = true;
    if (prior.priorLedgerRaw !== undefined) {
      try {
        writeTextSync(ledgerPath, prior.priorLedgerRaw);
      } catch (error) {
        logger.warn(
          `[factory lock] could not preserve prior ledger ${ledgerPath}: ${errorMessage(error)}`,
        );
      }
    }
    detachLaunchLedger(ledgerPath);
    const restored =
      prior.priorLockRaw !== undefined &&
      restoreHeldLock(lockPath, token, prior.priorLockRaw);
    if (!restored) {
      try {
        releaseLock(lockPath, token);
      } catch {
        // ignore
      }
    }
  };
  return {
    lockPath,
    ledgerPath,
    tookOver,
    ...(previousLaunchId !== undefined ? { previousLaunchId } : {}),
    release,
    releasePreservingPrior,
  };
}
