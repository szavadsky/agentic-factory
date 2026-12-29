/** Shared condition-wait observers for steer-watch timing tests. */

import type { SteerWatchTick } from "../../src/kernel/dispatch-types.js";
import { waitForCondition } from "../helpers/process.js";

export interface SteerWatchObserver {
  ticks: SteerWatchTick[];
  onTick: (tick: SteerWatchTick) => void;
  /** Waits until a tick satisfies `predicate`. */
  waitForTick: (
    predicate: (tick: SteerWatchTick) => boolean,
    label: string,
    timeoutMs?: number,
  ) => Promise<SteerWatchTick>;
}

function makeSteerWatch() {
  const ticks: SteerWatchTick[] = [];
  return {
    ticks,
    onTick: (tick: SteerWatchTick) => {
      ticks.push(tick);
    },
    waitForTick: async (
      predicate: (tick: SteerWatchTick) => boolean,
      label: string,
      timeoutMs = 10_000,
    ) => {
      let matched: SteerWatchTick | undefined;
      await waitForCondition(
        () => {
          matched = ticks.find(predicate);
          return matched !== undefined;
        },
        label,
        timeoutMs,
      );
      return matched!;
    },
  };
}

/** Records completed steer-watch ticks so tests can wait on real observations. */
export function steerWatchObserver(): SteerWatchObserver {
  return makeSteerWatch();
}

/** A monotonic clock tracking real wall time that tests can jump forward past debounce. */
export function jumpableClock(): {
  now: () => number;
  advanceTo: (targetNow: number) => void;
  advanceBy: (ms: number) => number;
} {
  let offset = 0;
  const now = () => Date.now() + offset;
  return {
    now,
    advanceTo: (targetNow) => {
      const delta = targetNow - now();
      if (delta > 0) offset += delta;
    },
    advanceBy: (ms) => {
      offset += ms;
      return now();
    },
  };
}

/** Sights a newly posted steer, advances `advanceClock` past debounce, and waits for re-evaluation. */
export async function waitPastDebounce(
  watch: SteerWatchObserver,
  afterPost: number,
  debounceMs: number,
  advanceTo: (targetNow: number) => void,
  label: string,
): Promise<SteerWatchTick> {
  const seen = await watch.waitForTick(
    (t) => t.startedAt > afterPost,
    `${label} sighted by watch`,
  );
  const targetNow = seen.now + debounceMs + 1;
  advanceTo(targetNow);
  return watch.waitForTick(
    (t) => t.now >= targetNow,
    `${label} evaluated past debounce`,
  );
}
