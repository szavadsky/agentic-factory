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
import { logger } from "../core/logger.js";
import { hostOs } from "../core/os/index.js";
import { generateLaunchId, setLaunchId } from "../core/seam-marker.js";
import {
  clearLaunchLedger,
  LaunchLedgerUnresolvedError,
  launchLedgerPathForLock,
  reapLaunchLedger,
  setLaunchLedgerPath,
} from "../core/launch-ledger.js";
// Import from the subpath, not the config barrel: the barrel drags the whole
// config graph (run/manifest/repos loaders and their schemas) into every
// process importing the lock, while the subpath keeps only what repositoryId needs.
import { repositoryId } from "../kernel/config/paths.js";
import type {
  AcquireRunLockOptions,
  GoalLockProbe,
  LockData,
  RunLockHandle,
} from "./types.js";

export type {
  AcquireRunLockOptions,
  GoalLockProbe,
  LockData,
  RunLockHandle,
} from "./types.js";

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

const isHolderGone = holderGone<Partial<LockData>>(
  (content) => [
    {
      pid: content.pid,
      startedAt: content.startedAt ?? undefined,
    },
  ],
  { alive: (pid) => hostOs().isProcessAlive(pid) },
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
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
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

/** Appends the `lock_takeover` journal entry, ignoring write failures. */
function appendTakeoverJournal(
  taskDir: string,
  task: string,
  previousLock: LockData | undefined,
): void {
  try {
    const journalPath = path.join(taskDir, "journal.ndjson");
    const entry = `${JSON.stringify({
      ts: new Date().toISOString(),
      type: "lock_takeover",
      task,
      previousPid: previousLock?.pid,
      previousHost: previousLock?.host,
      newPid: process.pid,
      newHost: os.hostname(),
    })}\n`;
    fs.mkdirSync(taskDir, { recursive: true });
    fs.appendFileSync(journalPath, entry, "utf8");
  } catch {
    // Ignore journal write failures during lock takeover
  }
}

/** Reports a takeover and records it in the task journal when one is named. */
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
  if (opts?.taskDir) {
    appendTakeoverJournal(opts.taskDir, task, previousLock);
  }
}

/** Reports an unresolved launch ledger encountered during takeover. */
function reportLedgerUnresolved(
  opts: AcquireRunLockOptions | undefined,
  task: string,
  ledgerPath: string,
  previousLock: LockData | undefined,
): void {
  logger.warn(
    `[factory lock] Unresolved launch ledger for task "${task}" (${ledgerPath})`,
  );
  opts?.onLedgerUnresolved?.({
    task,
    ledgerPath,
    ...(previousLock ? { previousLock } : {}),
  });
  if (opts?.taskDir) {
    try {
      const journalPath = path.join(opts.taskDir, "journal.ndjson");
      const entry = `${JSON.stringify({
        ts: new Date().toISOString(),
        type: "lock_takeover_ledger_unresolved",
        task,
        ledgerPath,
        previousPid: previousLock?.pid,
        newPid: process.pid,
      })}\n`;
      fs.mkdirSync(opts.taskDir, { recursive: true });
      fs.appendFileSync(journalPath, entry, "utf8");
    } catch {
      // Ignore journal write failures during unresolved ledger reporting
    }
  }
}

/**
 * Attempts to acquire the exclusive run lock for a task (§2).
 * Uses `@osdlc/file-lock` with process-start identity and race-safe stale takeover.
 * Returns a handle with `release()` on success, or `null` if held by a live process.
 */
export function acquireRunLock(
  repoRoot: string,
  task: string,
  opts?: AcquireRunLockOptions,
): RunLockHandle | null {
  const lockPath = getRunLockPath(repoRoot, task, opts);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const startedAt = processIdentity(process.pid);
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
  const claim = claimLock<Partial<LockData>>(lockPath, payload, {
    isStale: (held) => {
      const stale = isHeldLockStale(held);
      if (stale) {
        tookOver = true;
        previousLock = stripToken(held.content);
      }
      return stale;
    },
  });

  if (!claim.ok) {
    return null;
  }

  const ledgerPath = launchLedgerPathForLock(lockPath);
  // Every claim first reaps any preserved ledger; unresolved preserves it for
  // the next claim.
  const ledgerState = { unresolved: false };
  const handle = createRunLockHandle(
    lockPath,
    claim.token,
    tookOver,
    ledgerPath,
    ledgerState,
    previousLock?.launchId,
  );
  try {
    try {
      reapLaunchLedger(lockPath);
    } catch (error) {
      if (!(error instanceof LaunchLedgerUnresolvedError)) {
        throw error;
      }
      ledgerState.unresolved = true;
      reportLedgerUnresolved(opts, task, ledgerPath, previousLock);
    }
    setLaunchLedgerPath(ledgerPath);
    setLaunchId(launchId);

    if (tookOver) {
      recordTakeover(opts, task, previousLock, payload);
    }
    return handle;
  } catch (error) {
    // A throw past the claim leaves no caller holding the handle, so release
    // it rather than strand the goal locked by a failed launch.
    handle.release();
    throw error;
  }
}

function createRunLockHandle(
  lockPath: string,
  token: string,
  tookOver: boolean,
  ledgerPath: string,
  ledgerState: { unresolved: boolean },
  previousLaunchId: string | undefined,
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
    // An unresolved ledger survives release for the next claim.
    if (!ledgerState.unresolved) {
      clearLaunchLedger(ledgerPath);
    }
  };
  return {
    lockPath,
    ledgerPath,
    tookOver,
    ...(previousLaunchId !== undefined ? { previousLaunchId } : {}),
    release,
  };
}
