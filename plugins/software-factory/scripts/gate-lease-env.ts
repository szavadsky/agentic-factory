/** Admission wait limit, refusal record and holder naming shared by test runners. */
import { DEFAULT_GATE_LEASE_WAIT_MS } from "../src/core/test-workers.js";
import { formatWaitReasons } from "../src/core/lease-resources.js";
import type { LeaseWaitTimeoutError } from "../src/core/lease-store.js";
import type {
  LeaseStoreStatus,
  LeaseWaitReason,
} from "../src/core/lease-store-types.js";

/** Overrides the admission wait limit, in seconds. */
export const TESTS_GATE_WAIT_ENV = "FACTORY_TESTS_GATE_WAIT_SEC";

export const TESTS_GATE_HEARTBEAT_ENV = "FACTORY_TESTS_GATE_HEARTBEAT_MS";

/** Declared refusal-record path for a timed-out gate admission. */
export const TESTS_GATE_REFUSAL_PATH_ENV = "FACTORY_TESTS_GATE_REFUSAL_PATH";

/** Record kind a timed-out gate admission writes. */
export const TESTS_GATE_REFUSAL_KIND = "tests-gate-lease-timeout";

/** Set by the runner for the bun test children whose gate lease it already holds. */
export const TESTS_GATE_RUNNER_ENV = "FACTORY_TESTS_GATE_RUNNER";

/**
 * How long a run waits for its gate lease: the environment override, else the
 * gate's configured limit, else the default every gate shares.
 */
export function testsGateWaitMs(
  env: NodeJS.ProcessEnv = process.env,
  request?: { waitMs?: number },
): number {
  const seconds = Number(env[TESTS_GATE_WAIT_ENV]);
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : (request?.waitMs ?? DEFAULT_GATE_LEASE_WAIT_MS);
}

/**
 * Heartbeat expiry override for a raw test run's tests-gate lease, in
 * milliseconds; undefined leaves the store default in place.
 */
export function testsGateHeartbeatMs(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const ms = Number(env[TESTS_GATE_HEARTBEAT_ENV]);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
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

/**
 * What a timed-out admission should report: the lease error's waiting
 * reasons, plus holder lines only when a semaphore is among those reasons.
 */
export function gateLeaseTimeoutDetail(error: LeaseWaitTimeoutError): {
  detail: string;
  holders: string[];
  waitingFor: readonly LeaseWaitReason[];
} {
  const waitingFor = error.waitingFor ?? [];
  const semaphoreNames = [
    ...new Set(
      waitingFor
        .filter((reason) => reason.kind === "semaphore")
        .map((reason) => reason.name),
    ),
  ];
  const holders =
    semaphoreNames.length > 0
      ? gateLeaseHolders(error.status, semaphoreNames)
      : [];
  const reasonText = waitingFor.length > 0 ? formatWaitReasons(waitingFor) : "";
  const detail =
    reasonText === "" || error.message.includes(reasonText)
      ? error.message
      : `${error.message}; waiting for: ${reasonText}`;
  return { detail, holders, waitingFor };
}
