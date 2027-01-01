/**
 * The package's removals and renames, each with the bounded auto-retry of
 * `retry.ts`. Source, scripts and tests call these, never `fs.rm`/`fs.rename`
 * (the lint gate enforces it): Windows keeps a finished or killed process's
 * handles open for a while, so a single attempt fails at random.
 */
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "./os/index.js";
import { errorCode } from "./os/shared.js";
import { retryAsync, retrySync } from "./retry.js";
import type { RetryPolicy } from "./retry-types.js";

/** About ten seconds of backoff in all. */
const REMOVAL_ATTEMPTS = 25;
const RENAME_ATTEMPTS = 8;

/** A Windows sharing violation: another process still has the file open. */
function isSharingViolation(error: unknown): boolean {
  const code = errorCode(error);
  return (
    hostOs().platform === "windows" &&
    (code === "EPERM" || code === "EBUSY" || code === "EACCES")
  );
}

/**
 * Whether a failed removal or probe may succeed on a later try. `EPERM` and
 * `EACCES` are permanent outside Windows.
 */
export function isTransientFsError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EBUSY" || code === "ENOTEMPTY" || isSharingViolation(error);
}

export function fsRetryPolicy(attempts = REMOVAL_ATTEMPTS): RetryPolicy {
  return {
    attempts,
    transient: isTransientFsError,
    delayMs: (attempt) => Math.min(500, 50 * attempt),
  };
}

/** Renames retry on Windows only; a non-empty target is permanent. */
const RENAME_RETRY: RetryPolicy = {
  attempts: RENAME_ATTEMPTS,
  transient: isSharingViolation,
  delayMs: (attempt) => Math.min(250, 25 * 2 ** (attempt - 1)),
};

/** For the other filesystem calls that hit the same transient locks. */
export function retryFsSync<T>(run: () => T): T {
  return retrySync(run, fsRetryPolicy());
}

export function retryFs<T>(run: () => Promise<T>): Promise<T> {
  return retryAsync(run, fsRetryPolicy());
}

/**
 * Best-effort chmod of a tree: git loose objects are read-only, and Windows
 * refuses to delete read-only files. One stubborn path does not skip the rest.
 */
function chmodTreeWritable(dir: string): void {
  try {
    fs.chmodSync(dir, 0o700);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) chmodTreeWritable(entryPath);
      else if (entry.isFile()) makeFileWritable(entryPath);
    }
  } catch {
    // The retried removal reports what is still wrong.
  }
}

function makeFileWritable(file: string): void {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Ignore per-path errors.
  }
}

/**
 * The removal policy for a tree. Windows refuses to delete read-only files, so
 * there the tree is made writable once before the first retry. Elsewhere a
 * read-only directory is a deliberate refusal and stays one.
 */
function treePolicy(dir: string, attempts: number): RetryPolicy {
  const policy = fsRetryPolicy(attempts);
  return {
    ...policy,
    delayMs: (attempt) => {
      if (attempt === 1 && hostOs().platform === "windows") {
        chmodTreeWritable(dir);
      }
      return policy.delayMs(attempt);
    },
  };
}

/** Removes a tree or file; an absent path is not an error. */
export function removeTreeSync(dir: string, attempts = REMOVAL_ATTEMPTS): void {
  retrySync(
    () => fs.rmSync(dir, { recursive: true, force: true }),
    treePolicy(dir, attempts),
  );
}

export function removeTree(
  dir: string,
  attempts = REMOVAL_ATTEMPTS,
): Promise<void> {
  return retryAsync(
    () => fs.promises.rm(dir, { recursive: true, force: true }),
    treePolicy(dir, attempts),
  );
}

/** Removes one file or link, never a directory tree; absent is not an error. */
export function removeFileSync(
  file: string,
  attempts = REMOVAL_ATTEMPTS,
): void {
  retrySync(() => fs.rmSync(file, { force: true }), fsRetryPolicy(attempts));
}

export function removeFile(file: string): Promise<void> {
  return retryFs(() => fs.promises.rm(file, { force: true }));
}

export function renameSyncWithRetry(from: string, to: string): void {
  retrySync(() => fs.renameSync(from, to), RENAME_RETRY);
}

export function renameWithRetry(from: string, to: string): Promise<void> {
  return retryAsync(() => fs.promises.rename(from, to), RENAME_RETRY);
}
