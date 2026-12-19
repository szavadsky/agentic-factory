/**
 * Test-file-scoped temp cleanup, loaded via the `[test] preload` in
 * bunfig.toml. Helpers that create temp dirs register a remover here; the
 * preload's `afterAll` runs it when the file (isolated workers) or the whole
 * run (single process) ends. A `process.on("exit")` hook cannot do this job:
 * `bun test` never emits `exit` to listeners, so such hooks leaked a dir per
 * test file.
 */
import { afterAll } from "bun:test";

const pending = new Set<() => void>();

/** Runs `remove` when the current file or run ends; the returned fn unregisters it. */
export function removeAtFileEnd(remove: () => void): () => void {
  pending.add(remove);
  return () => {
    pending.delete(remove);
  };
}

// Standalone fixtures can import the helpers in this module without running
// under `bun test`. Bun then rejects the `afterAll` registration because it is
// outside of the test runner; in that case fall back to a `process.on("exit")`
// handler that runs the pending removers best-effort, and rethrow every other
// error.
try {
  afterAll(() => {
    const removers = [...pending];
    pending.clear();
    const failures: unknown[] = [];
    for (const remove of removers) {
      try {
        remove();
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length > 0) {
      const describe = (failure: unknown): string => {
        if (failure instanceof Error) {
          const errno = failure as Error & {
            code?: string;
            path?: string;
          };
          const label = errno.code || failure.name;
          const location = errno.path ? ` at ${errno.path}` : "";
          return `${label}${location}: ${failure.message}`;
        }
        if (
          typeof failure === "object" &&
          failure !== null &&
          "message" in failure
        ) {
          const e = failure as {
            code?: unknown;
            name?: unknown;
            path?: unknown;
            message?: unknown;
          };
          const label =
            typeof e.code === "string" && e.code
              ? e.code
              : typeof e.name === "string" && e.name
                ? e.name
                : "Error";
          const location =
            typeof e.path === "string" && e.path ? ` at ${e.path}` : "";
          const message =
            typeof e.message === "string" ? e.message : String(e.message);
          return `${label}${location}: ${message}`;
        }
        return String(failure);
      };
      const detail = failures.map(describe).join("; ");
      throw new AggregateError(failures, `temp cleanup failed: ${detail}`);
    }
  }, 120_000);
} catch (err) {
  if (
    !(err instanceof Error) ||
    !err.message.includes("outside of the test runner")
  ) {
    throw err;
  }
  process.on("exit", () => {
    const removers = [...pending];
    pending.clear();
    for (const remove of removers) {
      try {
        remove();
      } catch {
        // Best-effort: an exit handler cannot report failures.
      }
    }
  });
}
