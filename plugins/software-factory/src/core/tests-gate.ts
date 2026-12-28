/** Shared tests-gate semaphore names, admission wait limit and worker-share rules. */
import os from "node:os";
import { FAST_SUITE } from "./test-suites.js";
import type { LeaseStoreStatus } from "./lease-store-types.js";

/** Semaphore shared by every test run of the repo. */
export const TESTS_GATE_SEMAPHORE = "tests-gate";

/** Slow-lane semaphore serializing named slow suites. */
export const TESTS_GATE_SLOW_SEMAPHORE = "tests-gate-slow";

/** Fallback `tests-gate` max when no repo config declares it. */
export const DEFAULT_TESTS_GATE_MAX = 2;

/** Fallback `tests-gate-slow` max when no repo config declares it. */
export const DEFAULT_TESTS_GATE_SLOW_MAX = 1;

/** Overrides the admission wait limit, in seconds. */
export const TESTS_GATE_WAIT_ENV = "FACTORY_TESTS_GATE_WAIT_SEC";

/** Default admission wait limit in milliseconds (600 s). */
export const DEFAULT_TESTS_GATE_WAIT_MS = 600_000;

/** Declared refusal-record path for a timed-out tests-gate admission. */
export const TESTS_GATE_REFUSAL_PATH_ENV = "FACTORY_TESTS_GATE_REFUSAL_PATH";

/** Record kind a tests-gate admission timeout writes. */
export const TESTS_GATE_REFUSAL_KIND = "tests-gate-lease-timeout";

/** Overrides the exported CPU cap on workers for a test run. */
export const GATE_CPUS_ENV = "FACTORY_GATE_CPUS";

/** Caps the workers a single test run may use. */
export const MAX_TEST_WORKERS = 6;

/**
 * Admission wait bound: a positive finite override in seconds, else the
 * 600 s default. Independent of any gate deadline.
 */
export function testsGateWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const seconds = Number(env[TESTS_GATE_WAIT_ENV]);
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : DEFAULT_TESTS_GATE_WAIT_MS;
}

/** Whether a test run is slow: a named non-fast suite, or a full sweep. */
export function isSlowTestRun(options: {
  suiteName: string | undefined;
  hasFileFilter: boolean;
}): boolean {
  if (options.suiteName !== undefined) return options.suiteName !== FAST_SUITE;
  return !options.hasFileFilter;
}

/** Workers one gate holder may run: an equal share of the cores, at least one. */
export function workersPerGate(cpus: number, gateMax: number): number {
  return Math.max(1, Math.floor(cpus / gateMax));
}

/** Exported CPU cap for test workers, when a positive safe integer. */
function exportedWorkers(env: NodeJS.ProcessEnv): number | undefined {
  const gateCpus = Number(env[GATE_CPUS_ENV]);
  return Number.isSafeInteger(gateCpus) && gateCpus > 0 ? gateCpus : undefined;
}

/** Workers for one test run: a capped share of the host's CPUs and exported CPUs. */
export function testWorkers(
  env: NodeJS.ProcessEnv = process.env,
  gateMax: number = DEFAULT_TESTS_GATE_MAX,
  cpuCount: number = os.cpus().length,
): number {
  return Math.min(
    MAX_TEST_WORKERS,
    workersPerGate(cpuCount, gateMax),
    exportedWorkers(env) ?? Number.POSITIVE_INFINITY,
  );
}

/** Holder lines naming the live leases holding any of `semaphoreNames`. */
export function gateLeaseHolders(
  status: LeaseStoreStatus,
  semaphoreNames: readonly string[] = [
    TESTS_GATE_SEMAPHORE,
    TESTS_GATE_SLOW_SEMAPHORE,
  ],
): string[] {
  const names = new Set(semaphoreNames);
  const lines: string[] = [];
  for (const hold of status.holds) {
    const held = hold.semaphores
      .filter((sem) => names.has(sem.name))
      .map((sem) => sem.name);
    if (held.length === 0) continue;
    lines.push(
      `${held.join(", ")} held by pid ${hold.ownerPid} (lease ${hold.id})`,
    );
  }
  return lines;
}
