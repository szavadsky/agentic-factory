import type { HostSpeedMeasurement } from "../../src/core/host-speed.js";

/** Synthetic host speed measurement carrying a fixed slowdown factor. */
export function hostSpeed(slowdown: number): HostSpeedMeasurement {
  const operation = (medianMs: number) => ({
    medianMs,
    samplesMs: [medianMs, medianMs, medianMs],
    baselineMs: 10,
    slowdown,
  });
  return {
    slowdown,
    elapsedMs: 10,
    measuredAt: "2026-01-01T00:00:00.000Z",
    operations: {
      processStart: operation(1),
      diskWrite: operation(1),
      gitCommit: operation(1),
    },
  };
}
