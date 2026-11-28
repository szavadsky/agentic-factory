/**
 * Host pressure around one gate command: the 1-minute load average and how
 * many gate commands this process had running when it started and when it
 * ended. A timed-out gate keeps both so the infra verdict can tell a loaded
 * host from a broken gate.
 */
import os from "node:os";
import type { GateLoad, GateLoadSpan } from "./gates-types.js";

/** Gate commands in flight in this process; the sampler owns the count. */
let running = 0;

/** The host's 1-minute load average, rounded to the hundredth. */
function loadAverage(): number {
  return Math.round((os.loadavg()[0] ?? 0) * 100) / 100;
}

/**
 * Runs one gate command and samples host load and gate concurrency around it.
 * The count is taken once the command's own slot is held, so a gate waiting on
 * a semaphore or a `serial` mutex is not yet running.
 */
export async function withGateLoad<T>(
  run: () => Promise<T>,
): Promise<{ result: T; load: GateLoad }> {
  const startLoad = loadAverage();
  running += 1;
  const startGates = running;
  try {
    const result = await run();
    return {
      result,
      load: {
        load: { start: startLoad, end: loadAverage() },
        runningGates: { start: startGates, end: running },
      },
    };
  } finally {
    running -= 1;
  }
}

/** One finite start/end pair from a record, or undefined when absent or bad. */
function span(value: unknown): GateLoadSpan | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { start, end } = value as { start?: unknown; end?: unknown };
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isFinite(start) ||
    !Number.isFinite(end)
  )
    return undefined;
  return { start, end };
}

/**
 * The load evidence a gate record carries: both spans when it has them, one
 * when it has one, none for a record written before the evidence existed.
 */
export function gateLoadOf(details: unknown): Partial<GateLoad> {
  if (typeof details !== "object" || details === null) return {};
  const record = details as { load?: unknown; runningGates?: unknown };
  const load = span(record.load);
  const runningGates = span(record.runningGates);
  return {
    ...(load ? { load } : {}),
    ...(runningGates ? { runningGates } : {}),
  };
}

/** The prompt clause naming a gate's host pressure; empty for an old record. */
export function gateLoadNote(details: unknown): string {
  const evidence = gateLoadOf(details);
  const parts: string[] = [];
  if (evidence.load) {
    parts.push(`host load ${evidence.load.start}->${evidence.load.end}`);
  }
  if (evidence.runningGates) {
    parts.push(
      `gates running ${evidence.runningGates.start}->${evidence.runningGates.end}`,
    );
  }
  return parts.join("; ");
}
