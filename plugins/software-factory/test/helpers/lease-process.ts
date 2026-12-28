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
  timeoutMs = 10_000,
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
      const result = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(
            () => resolve({ done: true, value: undefined }),
            remaining,
          ),
        ),
      ]);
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
