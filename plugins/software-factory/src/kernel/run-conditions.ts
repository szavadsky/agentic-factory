/**
 * Reads what a test runner reported about the run behind one per-test runtime
 * map. The kernel adds the report's own file count, so a map can only compare
 * with one recorded under the same conditions.
 */

import type {
  GateRunConditions,
  RunCacheState,
  TestRunConditions,
} from "./run-conditions-types.js";

function isCacheState(value: unknown): value is RunCacheState {
  return value === "hit" || value === "miss" || value === "unknown";
}

function isWorkers(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
  );
}

function isSuite(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isFileCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Parses the conditions sidecar a test runner leaves beside its JUnit report.
 * A missing or malformed field throws: the gate records a red rather than a
 * runtime map nobody can compare.
 */
export function parseGateRunConditions(text: string): GateRunConditions {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `run conditions are not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("run conditions are not an object");
  }
  const conditions = raw as Record<string, unknown>;
  if (!isCacheState(conditions.cache)) {
    throw new Error(
      `run conditions cache must be hit, miss or unknown, got ${JSON.stringify(conditions.cache)}`,
    );
  }
  if (!isWorkers(conditions.workers)) {
    throw new Error(
      `run conditions workers must be a positive integer or null, got ${JSON.stringify(conditions.workers)}`,
    );
  }
  if (!isSuite(conditions.suite)) {
    throw new Error(
      `run conditions suite must be a string or null, got ${JSON.stringify(conditions.suite)}`,
    );
  }
  return {
    cache: conditions.cache,
    workers: conditions.workers,
    suite: conditions.suite,
  };
}

/** Whether a stored check detail is a full recorded conditions map. */
export function isTestRunConditions(
  value: unknown,
): value is TestRunConditions {
  if (typeof value !== "object" || value === null) return false;
  const conditions = value as Record<string, unknown>;
  return (
    isCacheState(conditions.cache) &&
    isWorkers(conditions.workers) &&
    isSuite(conditions.suite) &&
    isFileCount(conditions.fileCount)
  );
}
