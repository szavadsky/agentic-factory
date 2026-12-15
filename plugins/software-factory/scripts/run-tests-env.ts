/**
 * Environment decisions shared by the tests gate runners: positive-second
 * timeout knobs, and the names the `bun test` child must not inherit from
 * its gate (the report variables name that gate's report, and the skip
 * list applied to its file selection must not leak into a nested runner).
 */
import {
  TEST_SLOT_HELD_ENV,
  TEST_SLOT_RUNNER_ENV,
} from "../src/core/test-slots.js";
import { SKIP_EXCEPT_ENV, SKIP_TESTS_ENV } from "../src/kernel/cicd-skip.js";

/**
 * Read a positive timeout in seconds from an env var: the parsed value when
 * finite and > 0, otherwise the fallback (unset, blank, or invalid).
 */
export function positiveSecEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Environment names the test process must not inherit from this gate. The
 * report variables name this gate's report, so a test that spawns another
 * runner must not overwrite them. The skip names applied to this run's file
 * list must also be dropped, so a nested runner sees the whole suite.
 */
const TEST_ENV_DELETIONS = [
  "FACTORY_JUNIT_PATH",
  "FACTORY_FLAKE_PATH",
  SKIP_TESTS_ENV,
  SKIP_EXCEPT_ENV,
  TEST_SLOT_HELD_ENV,
] as const;

/**
 * The names this gate passes to the test process: the full inherited
 * environment minus {@link TEST_ENV_DELETIONS}.
 */
export function testEnvAllowlist(): string[] {
  return Object.keys(process.env).filter(
    (key) => !(TEST_ENV_DELETIONS as readonly string[]).includes(key),
  );
}

/**
 * The test process's environment overrides. The `undefined` values delete
 * even names inherited from the base environment; the preload re-derives
 * `TEST_SLOT_HELD_ENV` from `TEST_SLOT_RUNNER_ENV` for the child.
 */
export function testEnvSet(): Record<string, string | undefined> {
  return {
    [TEST_SLOT_RUNNER_ENV]: "1",
    FACTORY_JUNIT_PATH: undefined,
    FACTORY_FLAKE_PATH: undefined,
    [SKIP_TESTS_ENV]: undefined,
    [SKIP_EXCEPT_ENV]: undefined,
    [TEST_SLOT_HELD_ENV]: undefined,
  };
}
