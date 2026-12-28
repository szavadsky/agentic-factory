/**
 * Persisted per-test durations: Bun's timings file lives in the run's deleted
 * scratch, so after each sweep its file durations are merged into a store
 * outside the worktree, keyed by the repository checkout and package path.
 * The next run reads them to compute its suite limit; a test without a record
 * counts with a generous default.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeTextSync } from "./atomic-write.js";
import type {
  TestDurationRecord,
  TestDurations,
} from "./test-durations-types.js";

export const TEST_DURATIONS_PATH_ENV = "FACTORY_TEST_DURATIONS_PATH";

const MIN_RECORDED_DURATION_MS = 1;

/** Empty duration history. */
export function emptyTestDurations(): TestDurations {
  return { version: 1, files: {} };
}

/** Normalizes a test file key to forward slashes without a leading `./`. */
export function normalizeTestFile(file: string): string {
  const slashed = file.replace(/\\/g, "/");
  return slashed.startsWith("./") ? slashed.slice(2) : slashed;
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
  const record = parsed as { files?: unknown };
  if (typeof record.files !== "object" || record.files === null) {
    throw new Error(`test durations ${filePath} need a files object`);
  }
  const files: Record<string, TestDurationRecord> = {};
  for (const [file, value] of Object.entries(
    record.files as Record<string, unknown>,
  )) {
    if (typeof value !== "object" || value === null) continue;
    const entry = value as { durationMs?: unknown; hostSlowdown?: unknown };
    if (
      typeof entry.durationMs !== "number" ||
      !Number.isFinite(entry.durationMs) ||
      entry.durationMs <= 0
    ) {
      continue;
    }
    const slowdown =
      typeof entry.hostSlowdown === "number" &&
      Number.isFinite(entry.hostSlowdown) &&
      entry.hostSlowdown >= 1
        ? entry.hostSlowdown
        : 1;
    files[normalizeTestFile(file)] = {
      durationMs: entry.durationMs,
      hostSlowdown: slowdown,
    };
  }
  return { version: 1, files };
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
  const slowdown =
    Number.isFinite(options.hostSlowdown) && options.hostSlowdown >= 1
      ? options.hostSlowdown
      : 1;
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
