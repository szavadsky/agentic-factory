/** Admission wait limit, refusal record and holder naming shared by test runners. */
import type { LeaseStoreStatus } from "../src/core/lease-store-types.js";

/** Overrides the admission wait limit, in seconds. */
export const TESTS_GATE_WAIT_ENV = "FACTORY_TESTS_GATE_WAIT_SEC";

/** Default admission wait limit in milliseconds (600 s). */
export const DEFAULT_TESTS_GATE_WAIT_MS = 600_000;

/** Declared refusal-record path for a timed-out gate admission. */
export const TESTS_GATE_REFUSAL_PATH_ENV = "FACTORY_TESTS_GATE_REFUSAL_PATH";

/** Record kind a timed-out gate admission writes. */
export const TESTS_GATE_REFUSAL_KIND = "tests-gate-lease-timeout";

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

/** Holder lines naming the live leases holding any of `semaphoreNames`. */
export function gateLeaseHolders(
  status: LeaseStoreStatus,
  semaphoreNames: readonly string[],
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
