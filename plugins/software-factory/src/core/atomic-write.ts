/**
 * The kernel's atomic file writes: write a dot-hidden sibling temp file, then
 * rename it over the destination with the shared rename retry of `fs-retry.ts`.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  removeFile,
  removeFileSync,
  renameSyncWithRetry,
  renameWithRetry,
} from "./fs-retry.js";
import { KeyedMutex } from "./mutex.js";
import { hostOs } from "./os/index.js";

/** Concurrent writers to one path wait their turn instead of racing the rename. */
const writeQueues = new KeyedMutex();

/** A dot-hidden temp sibling path next to `file`, matched by temp cleanup. */
function atomicTempPath(file: string): string {
  return path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}`,
  );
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
    removeFileSync(temp);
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
      await removeFile(path.join(dir, entry)).catch(() => undefined);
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
    const tempPath = atomicTempPath(filePath);
    try {
      await fs.promises.writeFile(tempPath, content, "utf8");
      await renameWithRetry(tempPath, filePath);
    } catch (error) {
      await removeFile(tempPath).catch(() => undefined);
      throw error;
    }
  });
}
