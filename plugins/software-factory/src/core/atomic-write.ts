/**
 * The kernel's atomic file writes: write a dot-hidden sibling temp file, then
 * rename it over the destination. Windows retries a transient rename sharing
 * violation (antivirus, an open reader, another process) with bounded
 * exponential backoff; other systems fail at once.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { KeyedMutex } from "./mutex.js";
import { hostOs } from "./os/index.js";

const WINDOWS_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const MAX_WRITE_ATTEMPTS = 8;
const RETRY_BASE_MS = 25;
const RETRY_MAX_MS = 250;

/** Concurrent writers to one path wait their turn instead of racing the rename. */
const writeQueues = new KeyedMutex();

/** The backoff before retrying `attempt`, or undefined when the error is final. */
function retryDelayMs(error: unknown, attempt: number): number | undefined {
  if (attempt >= MAX_WRITE_ATTEMPTS || hostOs().platform !== "windows") {
    return undefined;
  }
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  if (typeof code !== "string" || !WINDOWS_TRANSIENT_RENAME_CODES.has(code)) {
    return undefined;
  }
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
}

function waitForRenameRetry(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A dot-hidden temp sibling path next to `file`, matched by temp cleanup. */
function atomicTempPath(file: string): string {
  return path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}`,
  );
}

/**
 * Renames `from` to `to`, retrying Windows transient sharing violations.
 * Other errors, other systems and exhausted retries throw the last error.
 */
export function renameSyncWithRetry(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const delay = retryDelayMs(error, attempt);
      if (delay === undefined) throw error;
      waitForRenameRetry(delay);
    }
  }
}

/**
 * Atomically writes text to `file` through a dot-hidden sibling temp and
 * {@link renameSyncWithRetry}. A failed write or rename removes the temp and
 * rethrows, leaving any previous file whole.
 */
export function writeTextSync(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = atomicTempPath(file);
  try {
    fs.writeFileSync(temp, content, "utf8");
    renameSyncWithRetry(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Sweeps abandoned temporary siblings for `base` in `dir`.
 *
 * The per-path queue is held while this runs, so leftovers from this process
 * are dead by definition. Files belonging to a foreign live pid and legacy
 * pid-less siblings are left in place for `clean` to handle.
 */
async function sweepAbandonedTemps(dir: string, base: string): Promise<void> {
  const prefix = `.${base}.tmp.`;
  const entries = await fs.promises.readdir(dir);
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const parts = entry.slice(prefix.length).split(".");
    if (parts.length !== 3) continue;
    const [pidPart, stampPart, randPart] = parts;
    if (
      pidPart === undefined ||
      stampPart === undefined ||
      randPart === undefined ||
      !/^\d+$/.test(pidPart) ||
      !/^\d+$/.test(stampPart) ||
      !/^[A-Za-z0-9]+$/.test(randPart)
    ) {
      continue;
    }
    const pid = Number(pidPart);
    if (pid === process.pid || !hostOs().isProcessAlive(pid)) {
      await fs.promises.unlink(path.join(dir, entry)).catch(() => undefined);
    }
  }
}

/**
 * Atomically writes text to a file by writing to a temporary sibling file first
 * and renaming it over the destination. Writes to the same path serialize, and
 * Windows retries a transient rename sharing violation (antivirus, an open
 * reader, another process) with bounded exponential backoff. The temporary
 * sibling is dot-hidden so directory scanners skip it mid-write; abandoned
 * siblings of dead writers are swept before writing.
 */
export async function writeTextAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(filePath);
  await writeQueues.runExclusive(path.resolve(filePath), async () => {
    await fs.promises.mkdir(dir, { recursive: true });
    await sweepAbandonedTemps(dir, path.basename(filePath));
    for (let attempt = 1; ; attempt++) {
      const tempPath = atomicTempPath(filePath);
      try {
        await fs.promises.writeFile(tempPath, content, "utf8");
        await fs.promises.rename(tempPath, filePath);
        return;
      } catch (error) {
        await fs.promises.unlink(tempPath).catch(() => undefined);
        const delay = retryDelayMs(error, attempt);
        if (delay === undefined) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  });
}
