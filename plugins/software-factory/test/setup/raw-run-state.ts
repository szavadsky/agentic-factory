/**
 * Per-invocation raw test-run state: a private per-user directory holding only
 * bounded regular files. Reads never follow symlinks, never block on FIFOs and
 * ignore malformed JSON.
 */
import fs from "node:fs";
import path from "node:path";
import { retryFsSync } from "../../src/core/fs-retry.js";

const MAX_STATE_BYTES = 64 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

function userSuffix(): string {
  return typeof process.getuid === "function"
    ? String(process.getuid())
    : "user";
}

/** Deterministic private state directory for this user under the temp root. */
export function rawStateDirectory(tmpDir: string): string {
  return path.join(tmpDir, `.factory-raw-gate-state-${userSuffix()}`);
}

/** Creates the private state directory (mode 0700) or validates an existing one. */
export function ensureRawStateDirectory(tmpDir: string): string {
  const dir = rawStateDirectory(tmpDir);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`raw-run state path is not a private directory: ${dir}`);
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error(
        `raw-run state directory is owned by another user: ${dir}`,
      );
    }
    if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  }
  return dir;
}

/** Reads a bounded regular file without following symlinks or blocking on FIFOs. */
export function readRawStateText(file: string): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) return undefined;
    return fs.readFileSync(fd, "utf8");
  } catch {
    return undefined;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Descriptor already closed.
    }
  }
}

/** Reads a JSON object from a regular state file; null, arrays and malformed text return undefined. */
export function readRawStateObject(
  file: string,
): Record<string, unknown> | undefined {
  const text = readRawStateText(file);
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Writes a regular state file with mode 0600. Exclusive creation returns false
 * when the file already exists; replacement removes a pre-existing symlink or
 * special file first so opening it cannot block.
 */
export function writeRawStateFile(
  file: string,
  content: string,
  exclusive: boolean,
): boolean {
  if (!exclusive) {
    try {
      const existing = fs.lstatSync(file);
      if (!existing.isFile()) retryFsSync(() => fs.unlinkSync(file));
    } catch {
      // Missing or already removable.
    }
  }
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    (exclusive ? fs.constants.O_EXCL : fs.constants.O_TRUNC) |
    O_NOFOLLOW |
    O_NONBLOCK;
  let fd: number;
  try {
    fd = fs.openSync(file, flags, 0o600);
  } catch (error) {
    if (exclusive && (error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`raw-run state path is not a regular file: ${file}`);
    }
    fs.writeFileSync(fd, content);
    return true;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Descriptor already closed.
    }
  }
}
