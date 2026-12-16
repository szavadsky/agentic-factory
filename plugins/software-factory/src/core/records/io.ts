import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { KeyedMutex } from "../mutex.js";
import { hostOs } from "../os/index.js";

const WINDOWS_TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const MAX_WRITE_ATTEMPTS = 8;
const RETRY_BASE_MS = 25;
const RETRY_MAX_MS = 250;

/** Concurrent writers to one path wait their turn instead of racing the rename. */
const writeQueues = new KeyedMutex();

function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
}

/**
 * Atomically writes text to a file by writing to a temporary sibling file first
 * and renaming it over the destination. Writes to the same path serialize, and
 * Windows retries a transient rename sharing violation (antivirus, an open
 * reader, another process) with bounded exponential backoff.
 */
export async function writeTextAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(filePath);
  const isWindows = hostOs().platform === "windows";

  await writeQueues.runExclusive(path.resolve(filePath), async () => {
    await fs.promises.mkdir(dir, { recursive: true });

    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      const tempPath = `${filePath}.tmp.${Date.now()}.${Math.random().toString(36).slice(2)}`;
      try {
        await fs.promises.writeFile(tempPath, content, "utf8");
        await fs.promises.rename(tempPath, filePath);
        return;
      } catch (error) {
        await fs.promises.unlink(tempPath).catch(() => undefined);
        const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
        const retryable =
          isWindows &&
          typeof code === "string" &&
          WINDOWS_TRANSIENT_CODES.has(code);
        if (!retryable || attempt === MAX_WRITE_ATTEMPTS) {
          throw error;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, retryDelayMs(attempt)),
        );
      }
    }
  });
}

/**
 * Atomically writes an object as YAML.
 */
export async function writeYamlAtomic(
  filePath: string,
  data: unknown,
): Promise<void> {
  const content = yaml.stringify(data);
  await writeTextAtomic(filePath, content);
}

/**
 * Reads and parses YAML file.
 */
export async function readYaml<T = unknown>(filePath: string): Promise<T> {
  const text = await fs.promises.readFile(filePath, "utf8");
  return yaml.parse(text) as T;
}

/**
 * Reads text file.
 */
export async function readText(filePath: string): Promise<string> {
  return fs.promises.readFile(filePath, "utf8");
}
