/** Atomic full-folder preparation, removal, and their exclusive prepare lock. */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claimLock,
  type HeldLock,
  holderGone,
  processIdentity,
  releaseLock,
} from "@osdlc/file-lock";
import { writeTextSync } from "../../core/atomic-write.js";
import { isENOENT } from "../../core/fs.js";
import { removeTreeSync, renameSyncWithRetry } from "../../core/fs-retry.js";
import {
  appendExcludeLine,
  isGitIgnored,
  isGitTracked,
  resolveGitExclude,
} from "../../core/git/exclude.js";
import { LAUNCH_FOLDERS_DIR } from "./launch-folder-types.js";

const PREPARE_LOCK = ".prepare.lock";
const CORRUPT_LOCK_GRACE_MS = 5_000;

interface PrepareLock {
  pid: number;
  host: string;
  startedAt?: string;
}

function prepareStaleRule(): (held: HeldLock<PrepareLock>) => boolean {
  const gone = holderGone<PrepareLock>((content) => [
    { pid: content.pid, startedAt: content.startedAt },
  ]);
  return (held) => {
    if (held.content === null) {
      return Date.now() - held.mtimeMs >= CORRUPT_LOCK_GRACE_MS;
    }
    const host = held.content.host;
    if (typeof host === "string" && host !== os.hostname()) return false;
    return gone(held);
  };
}

function claimPrepareLock(folderPath: string): {
  lockPath: string;
  token: string;
} {
  const lockPath = path.join(folderPath, PREPARE_LOCK);
  const startedAt = processIdentity(process.pid);
  const lockContent: PrepareLock = {
    pid: process.pid,
    host: os.hostname(),
    ...(startedAt !== null ? { startedAt } : {}),
  };
  const claim = claimLock<PrepareLock>(lockPath, lockContent, {
    isStale: prepareStaleRule(),
  });
  if (!claim.ok) {
    const holder = claim.holder?.content?.pid;
    throw new Error(
      `launch folder prepare already in progress for ${folderPath}` +
        (holder !== undefined ? ` (pid ${holder})` : ""),
    );
  }
  return { lockPath, token: claim.token };
}

function clearStalePrepareEntries(stepsDir: string, step: string): void {
  const prefixes = [`.tmp-${step}~`, `.bak-${step}~`];
  for (const entry of fs.readdirSync(stepsDir)) {
    if (prefixes.some((prefix) => entry.startsWith(prefix))) {
      removeTreeSync(path.join(stepsDir, entry));
    }
  }
}

/**
 * Replaces one step's step directory and manifest atomically under an
 * exclusive prepare lock. A concurrent prepare of the same identity throws
 * loudly; a dead holder's lock is taken over.
 */
export function prepareFolderSync(
  folderPath: string,
  step: string,
  files: Readonly<Record<string, string>>,
  manifestText: string,
): void {
  fs.mkdirSync(folderPath, { recursive: true });
  const lock = claimPrepareLock(folderPath);
  try {
    const stepsDir = path.join(folderPath, "steps");
    fs.mkdirSync(stepsDir, { recursive: true });
    clearStalePrepareEntries(stepsDir, step);
    const token = `${process.pid}-${randomBytes(4).toString("hex")}`;
    const tempDir = path.join(stepsDir, `.tmp-${step}~${token}`);
    const stepDir = path.join(stepsDir, step);
    const backupDir = path.join(stepsDir, `.bak-${step}~${token}`);
    let hadStep = false;
    let swapped = false;
    try {
      fs.mkdirSync(tempDir, { recursive: true });
      for (const relative of Object.keys(files).sort()) {
        writeTextSync(path.join(tempDir, relative), files[relative]!);
      }
      hadStep = fs.existsSync(stepDir);
      if (hadStep) renameSyncWithRetry(stepDir, backupDir);
      renameSyncWithRetry(tempDir, stepDir);
      swapped = true;
      writeTextSync(path.join(folderPath, "manifest.yaml"), manifestText);
    } catch (error) {
      try {
        if (swapped) {
          removeTreeSync(stepDir);
          if (hadStep && fs.existsSync(backupDir)) {
            renameSyncWithRetry(backupDir, stepDir);
          }
        } else if (
          hadStep &&
          !fs.existsSync(stepDir) &&
          fs.existsSync(backupDir)
        ) {
          renameSyncWithRetry(backupDir, stepDir);
        }
      } finally {
        removeTreeSync(tempDir);
      }
      throw error;
    }
    if (hadStep) removeTreeSync(backupDir);
  } finally {
    releaseLock(lock.lockPath, lock.token);
  }
}

/**
 * Removes one retired launch folder under the same exclusive prepare lock.
 * Returns `false` if the folder is already gone; throws loudly if a live
 * prepare holds the lock or deletion fails. `manifest.yaml` is deleted last
 * so a partial failure still leaves owner identity readable for retry.
 */
export function removeFolderSync(folderPath: string): boolean {
  if (!fs.existsSync(folderPath)) return false;
  let lock: { lockPath: string; token: string };
  try {
    lock = claimPrepareLock(folderPath);
  } catch (error) {
    if (isENOENT(error)) return false;
    throw error;
  }
  try {
    const entries = fs
      .readdirSync(folderPath)
      .filter((entry) => entry !== PREPARE_LOCK)
      .sort((a, b) =>
        a === "manifest.yaml"
          ? 1
          : b === "manifest.yaml"
            ? -1
            : a.localeCompare(b),
      );
    for (const entry of entries) {
      removeTreeSync(path.join(folderPath, entry));
    }
  } finally {
    releaseLock(lock.lockPath, lock.token);
  }
  try {
    fs.rmdirSync(folderPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") {
      return true;
    }
    throw error;
  }
  return true;
}

/**
 * Ensures `LAUNCH_FOLDERS_DIR` under `cwd` is excluded from git via the repo's
 * shared `.git/info/exclude` so `git status`, commits and `git clean -fd` never
 * see it. Outside a git work tree (e.g. a multi-repo parent directory or plain
 * directory), this is a no-op.
 */
export async function ensureLaunchFoldersExcluded(cwd: string): Promise<void> {
  if (!fs.existsSync(cwd)) return;
  const entry = await resolveGitExclude(cwd, LAUNCH_FOLDERS_DIR);
  if (!entry) return;
  if (await isGitTracked(cwd, LAUNCH_FOLDERS_DIR)) {
    throw new Error(
      `${LAUNCH_FOLDERS_DIR} under ${cwd} is tracked in git; untrack it so launch folders are never committed`,
    );
  }
  if (await isGitIgnored(cwd, LAUNCH_FOLDERS_DIR)) return;
  await appendExcludeLine(entry.excludeFile, entry.line);
  if (!(await isGitIgnored(cwd, LAUNCH_FOLDERS_DIR))) {
    throw new Error(
      `${LAUNCH_FOLDERS_DIR} under ${cwd} is not ignored by git (check .gitignore for a negation rule)`,
    );
  }
}
