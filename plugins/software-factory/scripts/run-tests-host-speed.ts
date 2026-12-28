/**
 * Host speed wiring for the tests gate runner: publishes the initial measurement
 * (seeded or measured once at run start), writes the JSON record, logs one
 * summary line, and re-measures after a timeout so the retry or subsequent
 * reader sees current host load.
 */
import path from "node:path";
import {
  createHostSpeedTracker,
  formatHostSpeedLine,
  HOST_SPEED_PATH_ENV,
  type HostSpeedMeasurement,
  measureHostSpeed,
  writeHostSpeed,
} from "../src/core/host-speed.js";
import { errorMessage } from "../src/core/text.js";

/** The declared JSON output path for host speed measurements, when set. */
export function declaredHostSpeedPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env[HOST_SPEED_PATH_ENV];
  return raw ? path.resolve(raw) : undefined;
}

export interface RunnerHostSpeed {
  measure(): Promise<HostSpeedMeasurement>;
  remeasureAfterTimeout(): Promise<HostSpeedMeasurement>;
  remeasureAfterTimeoutQuietly(): Promise<void>;
}

/**
 * Creates the runner's host-speed tracker rooted at `scratchDir`. Measurements
 * persist to `outputPath` when declared, otherwise `scratchDir/host-speed.json`.
 * When `seed` is provided, the first measurement uses it; timeout-driven
 * re-measurements always perform a fresh measurement.
 */
export function createRunnerHostSpeed(
  scratchDir: string,
  outputPath: string | undefined = declaredHostSpeedPath(),
  seed?: HostSpeedMeasurement,
): RunnerHostSpeed {
  const recordPath = outputPath ?? path.join(scratchDir, "host-speed.json");
  let seedMeasurement = seed;
  const tracker = createHostSpeedTracker(async () => {
    if (seedMeasurement !== undefined) {
      const measurement = seedMeasurement;
      seedMeasurement = undefined;
      return measurement;
    }
    return measureHostSpeed({ scratchRoot: scratchDir });
  });

  function publish(
    measurement: HostSpeedMeasurement,
    reason?: "timeout",
  ): HostSpeedMeasurement {
    writeHostSpeed(recordPath, measurement);
    const suffix = reason === "timeout" ? " (re-measured after timeout)" : "";
    console.error(
      `tests gate: host speed ${formatHostSpeedLine(measurement)}${suffix}`,
    );
    return measurement;
  }

  return {
    async measure(): Promise<HostSpeedMeasurement> {
      return publish(await tracker.current());
    },
    async remeasureAfterTimeout(): Promise<HostSpeedMeasurement> {
      seedMeasurement = undefined;
      tracker.recordTimeout();
      return publish(await tracker.current(), "timeout");
    },
    async remeasureAfterTimeoutQuietly(): Promise<void> {
      try {
        await this.remeasureAfterTimeout();
      } catch (error) {
        console.error(
          `tests gate: host speed re-measure after timeout failed: ${errorMessage(error)}`,
        );
      }
    },
  };
}
