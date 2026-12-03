/**
 * The default sleep behind the injectable sleep seam: a timer an AbortSignal
 * cancels, so the loser of a sleep race never holds the process.
 */
import type { SleepFn } from "./dispatch-types.js";

export const defaultSleep: SleepFn = (ms, opts) =>
  new Promise<void>((resolve) => {
    if (opts?.signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(onTimeout, ms);
    function onTimeout(): void {
      opts?.signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
  });
