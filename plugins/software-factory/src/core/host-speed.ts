/**
 * Host speed measurement: times a process start, a disk-synced file write and
 * a git commit to compute a slowdown factor (>= 1) for the current machine and
 * load. Exposed to the test runner and via `factory host-speed`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeTextSync } from "./atomic-write.js";
import { removeTreeSync } from "./fs-retry.js";
import { git } from "./git/exec.js";
import type {
  HostSpeedBaselines,
  HostSpeedMeasurement,
  HostSpeedOperation,
  HostSpeedProbe,
  HostSpeedTracker,
  MeasureHostSpeedOptions,
  OperationTiming,
} from "./host-speed-types.js";
import { runProcess } from "./proc.js";
import { stampScratchOwner } from "./scratch-owner.js";

export type {
  HostSpeedBaselines,
  HostSpeedMeasurement,
  HostSpeedOperation,
  HostSpeedTracker,
  MeasureHostSpeedOptions,
} from "./host-speed-types.js";

/** Environment variable naming the JSON file where the runner records its latest measurement. */
export const HOST_SPEED_PATH_ENV = "FACTORY_HOST_SPEED_PATH";

/** Environment variable carrying the scalar slowdown factor (>= 1) into a test run. */
export const HOST_SPEED_SLOWDOWN_ENV = "FACTORY_HOST_SPEED_SLOWDOWN";

/** Environment variable carrying a serialized host speed measurement into a test run. */
export const HOST_SPEED_MEASUREMENT_ENV = "FACTORY_HOST_SPEED_MEASUREMENT";

/** Default timed iterations per operation; median ignores a single cold-start outlier. */
export const DEFAULT_HOST_SPEED_ITERATIONS = 3;

/**
 * Reference unloaded-host durations (ms) for computing slowdown. A faster host
 * clamps to 1 rather than shortening limits below their base value.
 */
export const DEFAULT_HOST_SPEED_BASELINES: Readonly<HostSpeedBaselines> = {
  processStart: 20,
  diskWrite: 5,
  gitCommit: 50,
};

const OPERATIONS: readonly HostSpeedOperation[] = [
  "processStart",
  "diskWrite",
  "gitCommit",
];

const DISK_WRITE_BYTES = 4096;
const DISK_WRITE_PAYLOAD = Buffer.alloc(DISK_WRITE_BYTES, 0x61);

const PROBE_GIT_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: "Software Factory",
  GIT_AUTHOR_EMAIL: "factory@local",
  GIT_COMMITTER_NAME: "Software Factory",
  GIT_COMMITTER_EMAIL: "factory@local",
};

/** Computes the slowdown factor from a median duration and baseline, never below 1. */
export function computeSlowdown(medianMs: number, baselineMs: number): number {
  if (!Number.isFinite(baselineMs) || baselineMs <= 0) {
    throw new Error(
      `host speed baseline must be a positive finite number, got ${baselineMs}`,
    );
  }
  if (!Number.isFinite(medianMs) || medianMs <= 0) return 1;
  return Math.max(1, medianMs / baselineMs);
}

/** Computes the median of a non-empty list of finite numbers. */
export function medianOf(values: readonly number[]): number {
  if (values.length === 0) {
    throw new Error("cannot compute median of empty sample list");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function resolveIterations(raw: number | undefined): number {
  const iterations = raw ?? DEFAULT_HOST_SPEED_ITERATIONS;
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new Error(
      `host speed iterations must be a positive integer, got ${iterations}`,
    );
  }
  return iterations;
}

function resolveBaselines(
  overrides: Partial<HostSpeedBaselines> | undefined,
): HostSpeedBaselines {
  const baselines: HostSpeedBaselines = {
    ...DEFAULT_HOST_SPEED_BASELINES,
    ...overrides,
  };
  for (const op of OPERATIONS) {
    const value = baselines[op];
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(
        `host speed baseline for ${op} must be a positive finite number, got ${value}`,
      );
    }
  }
  return baselines;
}

/**
 * Builds the real host probe inside `scratchDir`. Repository initialization
 * runs during setup so timed `gitCommit` calls measure committing, not init.
 */
async function createDefaultHostSpeedProbe(
  scratchDir: string,
): Promise<HostSpeedProbe> {
  const writeFile = path.join(scratchDir, "fsync-probe.bin");
  const repoDir = path.join(scratchDir, "git-probe");
  fs.mkdirSync(repoDir, { recursive: true });

  // Isolate host git config (e.g. commit signing) out of the probe with an
  // empty global config, no system config, and no environment-supplied config
  // pairs (which override file config) so host settings cannot affect the
  // timed commits.
  const gitConfigFile = path.join(scratchDir, "gitconfig");
  fs.writeFileSync(gitConfigFile, "");
  const gitEnv: Record<string, string> = {
    ...PROBE_GIT_IDENTITY,
    GIT_CONFIG_GLOBAL: gitConfigFile,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_PARAMETERS: "",
  };

  await git(repoDir, ["init", "-q"], { env: gitEnv });
  let commitSeq = 0;

  return {
    async processStart(): Promise<void> {
      const result = await runProcess({
        cmd: [process.execPath, "-e", ""],
        cwd: scratchDir,
      });
      if (result.spawnFailed) {
        throw new Error(
          `host speed processStart probe failed to spawn: ${result.spawnFailed}`,
        );
      }
      if (result.timedOut || result.aborted || result.code !== 0) {
        throw new Error(
          `host speed processStart probe failed (code=${result.code}): ${result.stderr.trim()}`,
        );
      }
    },

    async diskWrite(): Promise<void> {
      const fd = fs.openSync(writeFile, "w");
      try {
        let offset = 0;
        while (offset < DISK_WRITE_PAYLOAD.length) {
          offset += fs.writeSync(
            fd,
            DISK_WRITE_PAYLOAD,
            offset,
            DISK_WRITE_PAYLOAD.length - offset,
          );
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    },

    async gitCommit(): Promise<void> {
      commitSeq += 1;
      fs.writeFileSync(path.join(repoDir, "probe.txt"), `tick ${commitSeq}\n`);
      await git(repoDir, ["add", "probe.txt"], { env: gitEnv });
      await git(repoDir, ["commit", "-q", "-m", `probe ${commitSeq}`], {
        env: gitEnv,
      });
    },
  };
}

async function timeOperation(
  run: () => Promise<void>,
  iterations: number,
  baselineMs: number,
  now: () => number,
): Promise<OperationTiming> {
  const samplesMs: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = now();
    await run();
    const elapsed = now() - start;
    samplesMs.push(Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0);
  }
  const medianMs = medianOf(samplesMs);
  return {
    medianMs,
    samplesMs,
    baselineMs,
    slowdown: computeSlowdown(medianMs, baselineMs),
  };
}

/**
 * Measures host speed by timing process start, fsync'd disk write, and git
 * commit. Overall slowdown is the maximum per-operation slowdown, never < 1.
 */
export async function measureHostSpeed(
  options: MeasureHostSpeedOptions = {},
): Promise<HostSpeedMeasurement> {
  const iterations = resolveIterations(options.iterations);
  const baselines = resolveBaselines(options.baselines);
  const now = options.now ?? (() => performance.now());
  const wallNow = options.wallNow ?? (() => Date.now());
  const totalStart = now();

  let scratchDir: string | undefined;
  try {
    let probe = options.probe;
    if (probe === undefined) {
      const root = options.scratchRoot ?? os.tmpdir();
      fs.mkdirSync(root, { recursive: true });
      scratchDir = fs.mkdtempSync(path.join(root, "factory-host-speed-"));
      stampScratchOwner(scratchDir);
      probe = await createDefaultHostSpeedProbe(scratchDir);
    }

    const processStart = await timeOperation(
      () => probe.processStart(),
      iterations,
      baselines.processStart,
      now,
    );
    const diskWrite = await timeOperation(
      () => probe.diskWrite(),
      iterations,
      baselines.diskWrite,
      now,
    );
    const gitCommit = await timeOperation(
      () => probe.gitCommit(),
      iterations,
      baselines.gitCommit,
      now,
    );

    const slowdown = Math.max(
      1,
      processStart.slowdown,
      diskWrite.slowdown,
      gitCommit.slowdown,
    );
    const elapsed = now() - totalStart;
    return {
      slowdown,
      elapsedMs: Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0,
      measuredAt: new Date(wallNow()).toISOString(),
      operations: { processStart, diskWrite, gitCommit },
    };
  } finally {
    if (scratchDir !== undefined) {
      removeTreeSync(scratchDir);
    }
  }
}

/**
 * Creates a tracker that measures once on first access and re-measures after
 * `recordTimeout()` (or immediately on `remeasure()`).
 */
export function createHostSpeedTracker(
  measure: () => Promise<HostSpeedMeasurement> = () => measureHostSpeed(),
): HostSpeedTracker {
  let cached: HostSpeedMeasurement | undefined;
  let stale = true;
  return {
    async current(): Promise<HostSpeedMeasurement> {
      if (stale || cached === undefined) {
        cached = await measure();
        stale = false;
      }
      return cached;
    },
    recordTimeout(): void {
      stale = true;
    },
    async remeasure(): Promise<HostSpeedMeasurement> {
      stale = true;
      return this.current();
    },
  };
}

/** Atomically writes a host speed measurement as JSON to `filePath`. */
export function writeHostSpeed(
  filePath: string,
  measurement: HostSpeedMeasurement,
): void {
  writeTextSync(filePath, `${JSON.stringify(measurement, null, 2)}\n`);
}

/** Formats a concise one-line summary of a host speed measurement. */
export function formatHostSpeedLine(measurement: HostSpeedMeasurement): string {
  const { processStart, diskWrite, gitCommit } = measurement.operations;
  return (
    `slowdown=${measurement.slowdown.toFixed(2)} ` +
    `(processStart=${processStart.medianMs.toFixed(1)}ms ` +
    `diskWrite=${diskWrite.medianMs.toFixed(1)}ms ` +
    `gitCommit=${gitCommit.medianMs.toFixed(1)}ms ` +
    `in ${measurement.elapsedMs.toFixed(0)}ms)`
  );
}

/** Parses and validates a serialized host speed measurement. */
export function parseHostSpeedMeasurement(raw: string): HostSpeedMeasurement {
  const parsed: unknown = JSON.parse(raw);
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const isFiniteNumber = (
    value: unknown,
    min: number,
    inclusive = true,
  ): value is number =>
    typeof value === "number" &&
    Number.isFinite(value) &&
    (inclusive ? value >= min : value > min);

  if (!isRecord(parsed)) {
    throw new Error(
      "invalid host speed measurement: measurement must be an object",
    );
  }
  if (!isFiniteNumber(parsed.slowdown, 1)) {
    throw new Error(
      "invalid host speed measurement: slowdown must be a finite number >= 1",
    );
  }
  if (!isFiniteNumber(parsed.elapsedMs, 0)) {
    throw new Error(
      "invalid host speed measurement: elapsedMs must be a finite number >= 0",
    );
  }
  if (typeof parsed.measuredAt !== "string") {
    throw new Error(
      "invalid host speed measurement: measuredAt must be a string",
    );
  }
  const operations = parsed.operations;
  if (!isRecord(operations)) {
    throw new Error(
      "invalid host speed measurement: operations must be an object",
    );
  }

  for (const op of OPERATIONS) {
    const label = `operations.${op}`;
    const timing = operations[op];
    if (!isRecord(timing)) {
      throw new Error(
        `invalid host speed measurement: ${label} must be an object`,
      );
    }
    if (!isFiniteNumber(timing.medianMs, 0)) {
      throw new Error(
        `invalid host speed measurement: ${label}.medianMs must be a finite number >= 0`,
      );
    }
    if (!isFiniteNumber(timing.baselineMs, 0, false)) {
      throw new Error(
        `invalid host speed measurement: ${label}.baselineMs must be a finite number > 0`,
      );
    }
    if (!isFiniteNumber(timing.slowdown, 1)) {
      throw new Error(
        `invalid host speed measurement: ${label}.slowdown must be a finite number >= 1`,
      );
    }
    if (
      !Array.isArray(timing.samplesMs) ||
      !timing.samplesMs.every(
        (sample: unknown) =>
          typeof sample === "number" && Number.isFinite(sample),
      )
    ) {
      throw new Error(
        `invalid host speed measurement: ${label}.samplesMs must be an array of finite numbers`,
      );
    }
  }
  return parsed as unknown as HostSpeedMeasurement;
}

/** Reads and parses a host speed measurement seed from `env`, if present. */
export function readHostSpeedSeedEnv(
  env: NodeJS.ProcessEnv = process.env,
): HostSpeedMeasurement | undefined {
  const raw = env[HOST_SPEED_MEASUREMENT_ENV];
  return raw === undefined || raw.trim() === ""
    ? undefined
    : parseHostSpeedMeasurement(raw);
}
