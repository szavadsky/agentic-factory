/**
 * The package's one auto-retry loop, sync and async. A policy caps the total
 * tries, so no retry is unbounded; the last failure is rethrown.
 */
import type { RetryPolicy } from "./retry-types.js";

const waitCell = new Int32Array(new SharedArrayBuffer(4));

export function retrySync<T>(run: () => T, policy: RetryPolicy): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return run();
    } catch (error) {
      if (attempt >= policy.attempts || !policy.transient(error)) throw error;
      Atomics.wait(waitCell, 0, 0, policy.delayMs(attempt));
    }
  }
}

export async function retryAsync<T>(
  run: () => Promise<T>,
  policy: RetryPolicy,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= policy.attempts || !policy.transient(error)) throw error;
      await Bun.sleep(policy.delayMs(attempt));
    }
  }
}
