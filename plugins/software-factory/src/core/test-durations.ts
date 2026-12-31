/**
 * Persisted per-test and per-flow durations: Bun's timings file lives in the
 * run's deleted scratch, so after each sweep its file durations and passing
 * end-to-end flow durations are merged into a store outside the worktree,
 * keyed by the repository checkout and package path. File durations feed the
 * computed suite limit; flow durations carry each run's host slowdown so runs
 * across machines can be compared and slowdowns beyond the usual spread raise
 * an advisory concern without turning the gate red.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeTextSync } from "./atomic-write.js";
import { medianOf } from "./host-speed.js";
import { isJsonObject } from "./json.js";
import type {
  FlowDurationSample,
  FlowSlowdownConcern,
  FlowTimingObservation,
  TestDurationRecord,
  TestDurations,
} from "./test-durations-types.js";

export type {
  FlowDurationSample,
  FlowSlowdownConcern,
  FlowTimingObservation,
  TestDurationRecord,
  TestDurations,
} from "./test-durations-types.js";

export const TEST_DURATIONS_PATH_ENV = "FACTORY_TEST_DURATIONS_PATH";

/** Environment variable naming the JSON file where the runner writes advisory e2e timing concerns. */
export const TIMING_CONCERNS_PATH_ENV = "FACTORY_TIMING_CONCERNS_PATH";

const MIN_RECORDED_DURATION_MS = 1;

/** Minimum prior passing samples required before evaluating a flow's usual spread. */
export const FLOW_SLOWDOWN_MIN_SAMPLES = 3;

/** Maximum recent passing samples retained per end-to-end flow. */
export const FLOW_HISTORY_MAX_SAMPLES = 20;

/** Multiplier on median absolute deviation (MAD) defining the usual spread. */
export const FLOW_SLOWDOWN_MAD_FACTOR = 3;

/** Minimum relative margin above median so tightly clustered samples do not alert on jitter. */
export const FLOW_SLOWDOWN_MIN_RELATIVE_MARGIN = 0.5;

/** Minimum absolute margin (ms) above median so very fast flows do not alert on timer noise. */
export const FLOW_SLOWDOWN_MIN_ABS_MARGIN_MS = 50;

const E2E_TEST_FILE_PATTERN = /(?:^|\/|-)e2e\.test\.[cm]?[jt]sx?$/i;

/** Empty duration history. */
export function emptyTestDurations(): TestDurations {
  return { version: 1, files: {} };
}

/** Normalizes a test file key to forward slashes without a leading `./`. */
export function normalizeTestFile(file: string): string {
  const slashed = file.replace(/\\/g, "/");
  return slashed.startsWith("./") ? slashed.slice(2) : slashed;
}

/** Whether a test file path names an end-to-end test file (`e2e.test.*` or `*-e2e.test.*`). */
export function isE2eTestFile(file: string): boolean {
  return E2E_TEST_FILE_PATTERN.test(normalizeTestFile(file));
}

/** Canonical identifier for one end-to-end user flow. */
export function flowKey(file: string, name: string): string {
  return `${normalizeTestFile(file)} > ${name}`;
}

function normalizeSlowdown(hostSlowdown: unknown): number {
  return typeof hostSlowdown === "number" &&
    Number.isFinite(hostSlowdown) &&
    hostSlowdown >= 1
    ? hostSlowdown
    : 1;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function realDir(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

function cacheHome(): string {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

/**
 * Resolves a `.git` directory or gitfile to the repository's common git dir
 * plus the package's relative path.
 */
function gitDirIdentity(
  dotGit: string,
  dir: string,
  start: string,
): string | undefined {
  const relative = path.relative(dir, start).split(path.sep).join("/");
  if (fs.statSync(dotGit).isDirectory()) {
    return `${realDir(dotGit)}\0${relative}`;
  }
  const text = fs.readFileSync(dotGit, "utf8");
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match?.[1]) return undefined;
  let gitdir = path.resolve(dir, match[1].trim());
  const parent = path.dirname(gitdir);
  if (path.basename(parent) === "worktrees") gitdir = path.dirname(parent);
  return `${realDir(gitdir)}\0${relative}`;
}

/** Identity from package.json for directories outside a git repository. */
function packageJsonIdentity(start: string): string | undefined {
  const pkgPath = path.join(start, "package.json");
  if (!fs.existsSync(pkgPath)) return undefined;
  const pkgText = fs.readFileSync(pkgPath, "utf8");
  const pkg = JSON.parse(pkgText) as { name?: unknown; version?: unknown };
  if (typeof pkg.name !== "string" || pkg.name.length === 0) return undefined;
  const version = typeof pkg.version === "string" ? pkg.version : "";
  return `pkg:${pkg.name}@${version}`;
}

/**
 * The repository-common identity of `packageDir`: all worktrees of one repo
 * share it, while distinct repos and fixture directories stay separate. The
 * package-relative path is appended so two packages in one repo never collide.
 */
function packageIdentity(packageDir: string): string {
  const start = realDir(packageDir);
  for (let dir = start; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    if (fs.existsSync(dotGit)) {
      const identity = gitDirIdentity(dotGit, dir, start);
      if (identity) return identity;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
  }
  return packageJsonIdentity(start) ?? start;
}

/** Where one package's duration history lives, outside every worktree. */
export function testDurationsPath(packageDir: string): string {
  const key = createHash("sha256")
    .update(packageIdentity(packageDir))
    .digest("hex")
    .slice(0, 24);
  return path.join(
    cacheHome(),
    ".cache",
    "factory",
    "test-durations",
    `${key}.json`,
  );
}

/**
 * The store path for one package, honoring an explicit env override (useful
 * for isolated test runs) when it is nonempty.
 */
export function resolveTestDurationsPath(
  packageDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env[TEST_DURATIONS_PATH_ENV]?.trim();
  if (override) return override;
  return testDurationsPath(packageDir);
}

function parseFlowHistory(
  raw: unknown,
): Record<string, FlowDurationSample[]> | undefined {
  if (!isJsonObject(raw)) {
    return undefined;
  }
  const flows: Record<string, FlowDurationSample[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue;
    const samples: FlowDurationSample[] = [];
    for (const item of value) {
      if (!isJsonObject(item)) {
        continue;
      }
      const entry = item as { durationMs?: unknown; hostSlowdown?: unknown };
      if (!isPositiveFinite(entry.durationMs)) continue;
      samples.push({
        durationMs: entry.durationMs,
        hostSlowdown: normalizeSlowdown(entry.hostSlowdown),
      });
    }
    if (samples.length > 0) {
      flows[key] = samples.slice(-FLOW_HISTORY_MAX_SAMPLES);
    }
  }
  return Object.keys(flows).length > 0 ? flows : undefined;
}

/**
 * Reads one package's duration history. A missing file is empty history; a
 * malformed file throws so callers can warn and fall back to unknown defaults.
 */
export function readTestDurations(filePath: string): TestDurations {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyTestDurations();
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `test durations ${filePath} are not JSON: ${String(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`test durations ${filePath} must be an object`);
  }
  const record = parsed as { files?: unknown; flows?: unknown };
  if (typeof record.files !== "object" || record.files === null) {
    throw new Error(`test durations ${filePath} need a files object`);
  }
  const files: Record<string, TestDurationRecord> = {};
  for (const [file, value] of Object.entries(
    record.files as Record<string, unknown>,
  )) {
    if (typeof value !== "object" || value === null) continue;
    const entry = value as { durationMs?: unknown; hostSlowdown?: unknown };
    if (!isPositiveFinite(entry.durationMs)) continue;
    files[normalizeTestFile(file)] = {
      durationMs: entry.durationMs,
      hostSlowdown: normalizeSlowdown(entry.hostSlowdown),
    };
  }
  const flows = parseFlowHistory(record.flows);
  return flows ? { version: 1, files, flows } : { version: 1, files };
}

/** Writes one package's duration history atomically. */
export function writeTestDurations(
  filePath: string,
  durations: TestDurations,
): void {
  writeTextSync(filePath, `${JSON.stringify(durations, null, 2)}\n`);
}

/**
 * Merges the finished-file durations from Bun's scratch timings file into the
 * durable store with the host slowdown of the run that observed them. Completed
 * files with a 0ms Bun timing are recorded as 1ms. Returns the number of
 * updated files; a missing timings file updates nothing.
 */
export function recordTestTimings(options: {
  storePath: string;
  timingsPath: string;
  hostSlowdown: number;
}): number {
  let timingsText: string;
  try {
    timingsText = fs.readFileSync(options.timingsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const parsed = JSON.parse(timingsText) as { files?: unknown };
  if (typeof parsed.files !== "object" || parsed.files === null) return 0;
  const slowdown = normalizeSlowdown(options.hostSlowdown);
  const durations = readTestDurations(options.storePath);
  let updated = 0;
  for (const [file, value] of Object.entries(
    parsed.files as Record<string, unknown>,
  )) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      continue;
    }
    durations.files[normalizeTestFile(file)] = {
      durationMs: Math.max(value, MIN_RECORDED_DURATION_MS),
      hostSlowdown: slowdown,
    };
    updated += 1;
  }
  if (updated > 0) writeTestDurations(options.storePath, durations);
  return updated;
}

/**
 * Evaluates whether a passing end-to-end flow's host-speed-normalized duration
 * exceeds its historical usual spread (median + max(3 * MAD, 50% of median,
 * 50ms)). Returns undefined when history has fewer than
 * `FLOW_SLOWDOWN_MIN_SAMPLES` samples or the run is within the usual spread.
 */
export function evaluateFlowSlowdown(
  flow: string,
  durationMs: number,
  hostSlowdown: number,
  priorSamples: readonly FlowDurationSample[],
): FlowSlowdownConcern | undefined {
  if (priorSamples.length < FLOW_SLOWDOWN_MIN_SAMPLES) return undefined;
  const slowdown = normalizeSlowdown(hostSlowdown);
  const normalizedMs = durationMs / slowdown;
  const priorNormalized = priorSamples.map(
    (sample) => sample.durationMs / normalizeSlowdown(sample.hostSlowdown),
  );
  const baselineMedianMs = medianOf(priorNormalized);
  const baselineMadMs = medianOf(
    priorNormalized.map((value) => Math.abs(value - baselineMedianMs)),
  );
  const spreadMargin = Math.max(
    FLOW_SLOWDOWN_MAD_FACTOR * baselineMadMs,
    baselineMedianMs * FLOW_SLOWDOWN_MIN_RELATIVE_MARGIN,
    FLOW_SLOWDOWN_MIN_ABS_MARGIN_MS,
  );
  const thresholdMs = baselineMedianMs + spreadMargin;
  if (normalizedMs <= thresholdMs) return undefined;
  return {
    flow,
    durationMs,
    hostSlowdown: slowdown,
    normalizedMs,
    baselineMedianMs,
    baselineMadMs,
    thresholdMs,
    sampleCount: priorSamples.length,
  };
}

/**
 * Records passing end-to-end flow timings into the durable duration store with
 * the run's host slowdown, evaluating each against prior normalized samples
 * before appending. Returns all slowdown concerns detected on this run.
 */
export function recordFlowTimings(options: {
  storePath: string;
  observations: readonly FlowTimingObservation[];
  hostSlowdown: number;
}): FlowSlowdownConcern[] {
  const e2eObservations = options.observations.filter(
    (obs) =>
      isE2eTestFile(obs.file) &&
      Number.isFinite(obs.durationMs) &&
      obs.durationMs >= 0,
  );
  if (e2eObservations.length === 0) return [];
  const slowdown = normalizeSlowdown(options.hostSlowdown);
  const durations = readTestDurations(options.storePath);
  const flows: Record<string, FlowDurationSample[]> = {
    ...(durations.flows ?? {}),
  };
  const concerns: FlowSlowdownConcern[] = [];
  for (const obs of e2eObservations) {
    const key = flowKey(obs.file, obs.name);
    const recordedMs = Math.max(obs.durationMs, MIN_RECORDED_DURATION_MS);
    const prior = flows[key] ?? [];
    const concern = evaluateFlowSlowdown(key, recordedMs, slowdown, prior);
    if (concern) concerns.push(concern);
    flows[key] = [
      ...prior,
      { durationMs: recordedMs, hostSlowdown: slowdown },
    ].slice(-FLOW_HISTORY_MAX_SAMPLES);
  }
  durations.flows = flows;
  writeTestDurations(options.storePath, durations);
  return concerns;
}

/** Formats one e2e flow timing slowdown concern as a single human-readable line. */
export function formatFlowSlowdownConcern(
  concern: FlowSlowdownConcern,
): string {
  return (
    `${concern.flow}: ${concern.durationMs.toFixed(0)}ms at hostSpeed=${concern.hostSlowdown.toFixed(2)}x ` +
    `(normalized ${concern.normalizedMs.toFixed(0)}ms > threshold ${concern.thresholdMs.toFixed(0)}ms; ` +
    `median ${concern.baselineMedianMs.toFixed(0)}ms, mad ${concern.baselineMadMs.toFixed(0)}ms over ${concern.sampleCount} runs)`
  );
}

/** Atomically writes advisory e2e timing concerns as JSON. */
export function writeTimingConcerns(
  filePath: string,
  concerns: readonly FlowSlowdownConcern[],
): void {
  writeTextSync(filePath, `${JSON.stringify(concerns, null, 2)}\n`);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Converts one stored JSON entry into a flow slowdown concern, or
 * `undefined` when the entry is not a valid concern.
 */
export function flowSlowdownConcernOf(
  entry: unknown,
): FlowSlowdownConcern | undefined {
  if (!isJsonObject(entry)) {
    return undefined;
  }
  const record = entry as Record<string, unknown>;
  if (
    typeof record.flow !== "string" ||
    record.flow.trim() === "" ||
    !isPositiveFinite(record.durationMs) ||
    typeof record.hostSlowdown !== "number" ||
    !Number.isFinite(record.hostSlowdown) ||
    record.hostSlowdown < 1 ||
    !isPositiveFinite(record.normalizedMs) ||
    !isPositiveFinite(record.baselineMedianMs) ||
    !isNonNegativeFinite(record.baselineMadMs) ||
    !isPositiveFinite(record.thresholdMs) ||
    typeof record.sampleCount !== "number" ||
    !Number.isInteger(record.sampleCount) ||
    record.sampleCount < 1
  ) {
    return undefined;
  }
  return {
    flow: record.flow,
    durationMs: record.durationMs,
    hostSlowdown: record.hostSlowdown,
    normalizedMs: record.normalizedMs,
    baselineMedianMs: record.baselineMedianMs,
    baselineMadMs: record.baselineMadMs,
    thresholdMs: record.thresholdMs,
    sampleCount: record.sampleCount,
  };
}

/** Validates a parsed JSON value as a stored list of e2e flow slowdown concerns. */
function storedTimingConcerns(parsed: unknown): FlowSlowdownConcern[] {
  if (!Array.isArray(parsed)) {
    throw new Error("timing concerns record must be a JSON array");
  }
  const concerns: FlowSlowdownConcern[] = [];
  for (const item of parsed) {
    if (!isJsonObject(item)) {
      throw new Error("timing concern entry must be an object");
    }
    const concern = flowSlowdownConcernOf(item);
    if (!concern) {
      throw new Error("timing concern entry has invalid fields");
    }
    concerns.push(concern);
  }
  return concerns;
}

/** Parses and validates a serialized list of e2e flow slowdown concerns. */
export function parseTimingConcerns(raw: string): FlowSlowdownConcern[] {
  return storedTimingConcerns(JSON.parse(raw));
}
