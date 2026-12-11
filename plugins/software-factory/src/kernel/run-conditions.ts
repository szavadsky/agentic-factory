/**
 * Reads what a test runner reported about the run behind one per-test runtime
 * map. The kernel adds the report's own file count, so a map can only compare
 * with one recorded under the same conditions.
 */

import { z } from "zod";
import { errorMessage } from "../core/text.js";
import type { GateRunConditions } from "./run-conditions-types.js";
import type { TestRunConditions } from "./run-conditions-types.js";

const cacheError = (iss: { input: unknown }) =>
  `run conditions cache must be hit, miss or unknown, got ${JSON.stringify(iss.input)}`;
const workersError = (iss: { input: unknown }) =>
  `run conditions workers must be a positive integer or null, got ${JSON.stringify(iss.input)}`;
const suiteError = (iss: { input: unknown }) =>
  `run conditions suite must be a string or null, got ${JSON.stringify(iss.input)}`;

const gateRunConditionsSchema = z.object(
  {
    cache: z.enum(["hit", "miss", "unknown"], { error: cacheError }),
    workers: z.number({ error: workersError }).int().positive().nullable(),
    suite: z.string({ error: suiteError }).nullable(),
  },
  { error: "run conditions are not an object" },
);

const testRunConditionsSchema = gateRunConditionsSchema.extend({
  fileCount: z.number().int().nonnegative(),
});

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
    throw new Error(`run conditions are not JSON: ${errorMessage(error)}`);
  }
  const parsed = gateRunConditionsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]!.message);
  }
  return parsed.data;
}

/** Whether a stored check detail is a full recorded conditions map. */
export function isTestRunConditions(
  value: unknown,
): value is TestRunConditions {
  return testRunConditionsSchema.safeParse(value).success;
}

/**
 * Whether two maps agree on cache, workers and suite; file count is excluded
 * so a goal-start and current run that added or removed a fast file still
 * compare their shared tests, while merged maps compare file counts exactly
 * elsewhere.
 */
export function sameRunConditions(
  a: GateRunConditions,
  b: GateRunConditions,
): boolean {
  return a.cache === b.cache && a.workers === b.workers && a.suite === b.suite;
}
