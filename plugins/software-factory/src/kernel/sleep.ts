/**
 * The default sleep behind the injectable sleep seam: a timer an AbortSignal
 * cancels, so the loser of a sleep race never holds the process.
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { SleepFn } from "./dispatch-types.js";

export const defaultSleep: SleepFn = (ms, opts) =>
  sleep(ms, undefined, opts).catch((err: unknown) => {
    if (err instanceof Error && err.name === "AbortError") return;
    throw err;
  });
