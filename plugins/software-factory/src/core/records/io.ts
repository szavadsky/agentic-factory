import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { hostOs } from "../os/index.js";

const WINDOWS_TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const MAX_WRITE_ATTEMPTS = 6;

/**
 * Atomically writes text to a file by writing to a temporary sibling file first
 * and renaming it over the destination.
 */
export async function writeTextAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });

  const isWindows = hostOs().platform === "windows";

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
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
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
