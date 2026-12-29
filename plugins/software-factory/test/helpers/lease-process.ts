import { Database } from "bun:sqlite";
import { readLeaseStoreStatus } from "../../src/core/lease-store.js";

/** Child-process helpers for lease-store process tests. */

export function spawnBun(
  script: string,
  spawned: ReturnType<typeof Bun.spawn>[],
  env: Record<string, string | undefined> = {},
): ReturnType<typeof Bun.spawn> {
  const child = Bun.spawn([process.execPath, "-e", script], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  spawned.push(child);
  return child;
}

export async function readLine(
  stream: ReadableStream<Uint8Array>,
  prefix: string,
  timeoutMs = 30_000,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.startsWith(prefix)) return line;
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`timed out waiting for "${prefix}" (got: ${buf})`);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        reader.read(),
        new Promise<{ timedOut: true }>((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), remaining);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if ("timedOut" in result) {
        throw new Error(`timed out waiting for "${prefix}" (got: ${buf})`);
      }
      if (result.done || !result.value) {
        throw new Error(`stream ended before "${prefix}" (got: ${buf})`);
      }
      buf += decoder.decode(result.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function waitFor<T>(
  check: () => T | undefined,
  label: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** Waits until a lease row's `expires_at` advances strictly past `afterMs` (or its initial value). */
export async function waitForExpiryPast(
  dbPath: string,
  state: "waiting" | "held",
  label: string,
  afterMs?: number,
): Promise<number> {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const read = () =>
      (
        db.query(`SELECT expires_at FROM leases WHERE state = ?`).get(state) as
          | { expires_at: number }
          | undefined
      )?.expires_at;
    const base = afterMs ?? read()!;
    await waitFor(() => ((read() ?? 0) > base ? true : undefined), label);
    return base;
  } finally {
    db.close();
  }
}

/** Runs `fn` with `FACTORY_LEASE_DB` pointed at `dbPath`, restoring afterward. */
export async function withLeaseDb<T>(
  dbPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = process.env.FACTORY_LEASE_DB;
  process.env.FACTORY_LEASE_DB = dbPath;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.FACTORY_LEASE_DB;
    else process.env.FACTORY_LEASE_DB = prev;
  }
}

/** The first request queued in the store at `dbPath` for the semaphore `name`. */
export function queuedRequest(dbPath: string, name: string) {
  return waitFor(
    () =>
      readLeaseStoreStatus({ dbPath }).waiting.find((lease) =>
        lease.semaphores.some((sem) => sem.name === name),
      ),
    `a request waiting for ${name}`,
  );
}
