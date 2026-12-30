/** Shared helpers for `factory lease` CLI tests. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";

export const FACTORY_BIN = path.resolve(
  import.meta.dir,
  "../../bin/factory.ts",
);
export const IS_WIN = process.platform === "win32";

export function makeTempDir(tempDirs: string[], prefix = "lease-cli-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function runFactory(
  args: string[],
  dbPath: string,
  spawned: ReturnType<typeof Bun.spawn>[],
  opts?: { cwd?: string; env?: Record<string, string | undefined> },
): ReturnType<typeof Bun.spawn> {
  const child = Bun.spawn([process.execPath, FACTORY_BIN, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    cwd: opts?.cwd,
    env: { ...process.env, ...opts?.env, FACTORY_LEASE_DB: dbPath },
  });
  spawned.push(child);
  return child;
}

export async function collect(child: ReturnType<typeof Bun.spawn>) {
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout as ReadableStream<Uint8Array>).text(),
    new Response(child.stderr as ReadableStream<Uint8Array>).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

export function writeInput(
  child: ReturnType<typeof Bun.spawn>,
  text: string,
): void {
  const stdin = child.stdin as Bun.FileSink;
  stdin.write(text);
  stdin.end();
}

export async function cleanupLeaseTest(
  spawned: ReturnType<typeof Bun.spawn>[],
  tempDirs: string[],
): Promise<void> {
  while (spawned.length > 0) {
    const child = spawned.pop()!;
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  }
  while (tempDirs.length > 0) {
    removeTreeSync(tempDirs.pop()!);
  }
}
