/** Atomic full-folder preparation and its exclusive prepare lock. */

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
import { hostOs } from "../../core/os/index.js";

const PREPARE_LOCK = ".prepare.lock";
const CORRUPT_LOCK_GRACE_MS = 5_000;

function sleepRenameRetry(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Writes one file through a sibling temp and rename, retrying Windows locks. */
export function writeTextSync(file: string, content: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(
    dir,
    `.${path.basename(file)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  fs.writeFileSync(temp, content, "utf8");
  const transient = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(temp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        hostOs().platform !== "windows" ||
        code === undefined ||
        !transient.has(code) ||
        attempt >= 8
      ) {
        fs.rmSync(temp, { force: true });
        throw error;
      }
      sleepRenameRetry(Math.min(250, 25 * 2 ** (attempt - 1)));
    }
  }
}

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

function renameSyncRetry(from: string, to: string): void {
  const transient = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        hostOs().platform !== "windows" ||
        code === undefined ||
        !transient.has(code) ||
        attempt >= 8
      ) {
        throw error;
      }
      sleepRenameRetry(Math.min(250, 25 * 2 ** (attempt - 1)));
    }
  }
}

function clearStalePrepareEntries(stepsDir: string, step: string): void {
  const prefixes = [`.tmp-${step}~`, `.bak-${step}~`];
  for (const entry of fs.readdirSync(stepsDir)) {
    if (prefixes.some((prefix) => entry.startsWith(prefix))) {
      fs.rmSync(path.join(stepsDir, entry), {
        recursive: true,
        force: true,
      });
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
  try {
    const stepsDir = path.join(folderPath, "steps");
    fs.mkdirSync(stepsDir, { recursive: true });
    clearStalePrepareEntries(stepsDir, step);
    const token = `${process.pid}-${randomBytes(4).toString("hex")}`;
    const tempDir = path.join(stepsDir, `.tmp-${step}~${token}`);
    fs.mkdirSync(tempDir, { recursive: true });
    try {
      for (const relative of Object.keys(files).sort()) {
        writeTextSync(path.join(tempDir, relative), files[relative]!);
      }
      const stepDir = path.join(stepsDir, step);
      const backupDir = path.join(stepsDir, `.bak-${step}~${token}`);
      const hadStep = fs.existsSync(stepDir);
      if (hadStep) renameSyncRetry(stepDir, backupDir);
      try {
        renameSyncRetry(tempDir, stepDir);
      } catch (error) {
        if (hadStep && !fs.existsSync(stepDir) && fs.existsSync(backupDir)) {
          renameSyncRetry(backupDir, stepDir);
        }
        throw error;
      }
      if (hadStep) fs.rmSync(backupDir, { recursive: true, force: true });
    } catch (error) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      throw error;
    }
    writeTextSync(path.join(folderPath, "manifest.yaml"), manifestText);
  } finally {
    releaseLock(lockPath, claim.token);
  }
}
