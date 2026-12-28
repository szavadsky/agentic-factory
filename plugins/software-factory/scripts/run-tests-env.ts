/**
 * Environment decisions shared by the tests gate runners: positive-second
 * timeout knobs, and the names the `bun test` child must not inherit from
 * its gate (the report variables name that gate's report, and the skip
 * list applied to its file selection must not leak into a nested runner);
 * those names are deleted explicitly via `testEnvSet`'s `undefined` values.
 */
import {
  HOST_SPEED_MEASUREMENT_ENV,
  HOST_SPEED_PATH_ENV,
} from "../src/core/host-speed.js";
import { RUN_BUDGET_ENV, RUN_WAITS_PATH_ENV } from "../src/core/run-budget.js";
import { TEST_DURATIONS_PATH_ENV } from "../src/core/test-durations.js";
import {
  TEST_SLOT_HELD_ENV,
  TEST_SLOT_RUNNER_ENV,
} from "../src/core/test-slots.js";
import { SKIP_EXCEPT_ENV, SKIP_TESTS_ENV } from "../src/kernel/cicd-skip.js";

/**
 * Read a positive timeout in seconds from an env var: the parsed value when
 * finite and > 0, otherwise the fallback (unset, blank, or invalid).
 */
export function positiveSecEnv(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * The test process's environment overrides. The `undefined` values delete
 * even names the inherited environment carries; the preload re-derives
 * `TEST_SLOT_HELD_ENV` from `TEST_SLOT_RUNNER_ENV` for the child.
 * `FACTORY_SLOT_REFUSAL_PATH` names this runner's admission record, so a
 * test worker holding it could forge a refusal this run never made.
 * The settlement path/token name this runner's record and invocation
 * token, so a test worker holding them could forge a settlement failure.
 */
export function testEnvSet(): Record<string, string | undefined> {
  return {
    [TEST_SLOT_RUNNER_ENV]: "1",
    FACTORY_JUNIT_PATH: undefined,
    FACTORY_FLAKE_PATH: undefined,
    FACTORY_SLOT_REFUSAL_PATH: undefined,
    FACTORY_SETTLEMENT_PATH: undefined,
    FACTORY_SETTLEMENT_TOKEN: undefined,
    [HOST_SPEED_PATH_ENV]: undefined,
    [HOST_SPEED_MEASUREMENT_ENV]: undefined,
    [RUN_BUDGET_ENV]: undefined,
    [RUN_WAITS_PATH_ENV]: undefined,
    [TEST_DURATIONS_PATH_ENV]: undefined,
    [SKIP_TESTS_ENV]: undefined,
    [SKIP_EXCEPT_ENV]: undefined,
    [TEST_SLOT_HELD_ENV]: undefined,
  };
}
