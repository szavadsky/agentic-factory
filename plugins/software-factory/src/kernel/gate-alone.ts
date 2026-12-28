/**
 * The rerun-alone rule: a gate that timed out, could not start or was killed by
 * the host says nothing about the tree yet. It runs once more holding every slot
 * of its semaphores, and only that run is adjudicated.
 */
import type { CheckResult } from "../core/checks/types.js";
import {
  currentLeaseSemaphoreNames,
  currentLeaseTokens,
} from "../core/lease-context.js";
import {
  acquireLease,
  LeaseAbortedError,
  LeaseWaitTimeoutError,
} from "../core/lease-store.js";
import type {
  Lease,
  LeaseSemaphoreRequest,
} from "../core/lease-store-types.js";
import { logger } from "../core/logger.js";
import {
  AcquireAborted,
  AcquireTimeoutError,
  type Semaphores,
} from "../core/semaphores.js";
import type { Release } from "../core/semaphores-types.js";
import { gateLoadNote, gateLoadOf } from "./gate-load.js";
import type {
  DeclaredGateRun,
  GateFirstRun,
  GateLeaseOptions,
} from "./gates-types.js";
import { hostFault } from "./infra-gates.js";
import type { GateConfig } from "./types.js";

/**
 * Bound on the queued wait for a gate's declared semaphores; a longer queue
 * sends the gate to its run alone instead of silent seat-holding, because the
 * checks turn holding the script permit waits here doing no work.
 */
export const GATE_SEMAPHORE_WAIT_MS = 120_000;

/**
 * Bound on the wait for every slot before a run alone: the holders drain within
 * their own walls, and a wait that outlasts them is a queue that never clears.
 */
const GATE_ALONE_WAIT_MS = 3_600_000;

function detailsOf(check: CheckResult): Record<string, unknown> {
  return check.details as Record<string, unknown>;
}

/** The alone run's check, carrying what the run it replaced reported. */
function aloneCheck(check: CheckResult, first: GateFirstRun): CheckResult {
  const details = { ...detailsOf(check), firstRun: first };
  if (!check.ok) return { ...check, details };
  const load = gateLoadNote(first);
  return {
    ...check,
    summary: `${check.summary}; host-load note: passed alone after ${first.summary}${load ? ` (${load})` : ""}`,
    details,
  };
}

/** Maps a gate's declared semaphores to lease requests with their config scope. */
function gateLeaseRequests(
  names: readonly string[],
  semaphores: Semaphores | undefined,
  options: GateLeaseOptions | undefined,
): LeaseSemaphoreRequest[] {
  if (semaphores === undefined || names.length === 0) return [];
  const unique = [...new Set(names)].sort();
  const declaredIn =
    typeof options === "string" ? options : options?.declaredIn;
  const scope = typeof options === "string" ? undefined : options?.scope;
  const resolve = typeof options === "string" ? undefined : options?.resolve;
  const requests: LeaseSemaphoreRequest[] = [];
  for (const name of unique) {
    const declared = resolve?.(name);
    if (declared !== undefined) {
      requests.push(declared);
      continue;
    }
    const max = semaphores.limit(name);
    if (max === undefined) continue;
    requests.push({
      name,
      max,
      declaredIn: declaredIn ?? "gate-config",
      ...(scope !== undefined ? { scope } : {}),
    });
  }
  return requests;
}

/** Acquires the machine-wide lease for a gate, translating wait faults into semaphore errors. */
async function acquireGateLease(
  requests: readonly LeaseSemaphoreRequest[],
  signal: AbortSignal | undefined,
  waitMs: number,
): Promise<Lease | undefined> {
  if (requests.length === 0) return undefined;
  try {
    const outerTokens = currentLeaseTokens();
    return await acquireLease(
      {
        semaphores: requests,
        priority: 0,
        waitLimitMs: waitMs,
      },
      {
        signal,
        writeLeaseFile: true,
        ...(outerTokens.length > 0 ? { outerTokens: [...outerTokens] } : {}),
      },
    );
  } catch (error) {
    if (error instanceof LeaseAbortedError) throw new AcquireAborted();
    if (error instanceof LeaseWaitTimeoutError) {
      const snapshot = requests.map(({ name, max }) => {
        const matching = error.status.holds.filter((hold) =>
          hold.semaphores.some((sem) => sem.name === name),
        );
        const exclusive = matching.some((hold) =>
          hold.semaphores.some(
            (sem) => sem.name === name && sem.allSlots === true,
          ),
        );
        return {
          name,
          held: exclusive ? Math.max(matching.length, max) : matching.length,
          max,
        };
      });
      throw new AcquireTimeoutError(waitMs, snapshot);
    }
    throw error;
  }
}

/**
 * Gate semaphores the active enclosing lease does not already cover; those
 * would deadlock if acquired again in-process.
 */
function localGateNames(names: readonly string[]): string[] {
  const covered = currentLeaseSemaphoreNames();
  return names.filter((name) => !covered.has(name));
}

/**
 * Runs `run` holding the gate's semaphores (both in-process and machine-wide),
 * and once more holding all of their slots when the host failed the first run
 * or the in-process semaphore wait was refused. A first run that cannot be
 * repeated alone keeps its own result; a gate that never ran at all rejects
 * with AcquireTimeoutError. `waitMs` overrides both semaphore wait bounds.
 */
export async function runGateHolding(
  gate: Pick<GateConfig, "id" | "semaphores">,
  semaphores: Semaphores | undefined,
  signal: AbortSignal | undefined,
  waitMs: number | undefined,
  run: (lease?: Lease) => Promise<DeclaredGateRun>,
  leaseOptions?: GateLeaseOptions,
): Promise<DeclaredGateRun> {
  const names = gate.semaphores ?? [];
  const localNames = localGateNames(names);
  const leaseRequests = gateLeaseRequests(names, semaphores, leaseOptions);
  const acquireLeaseOrRelease = async (
    release: Release | undefined,
    alone: boolean,
  ): Promise<Lease | undefined> => {
    let lease: Lease | undefined;
    try {
      // A grant can land in the abort's tick; spawning now would outlive the reap.
      if (signal?.aborted) throw new AcquireAborted();
      lease = await acquireGateLease(
        alone
          ? leaseRequests.map((request) => ({ ...request, allSlots: true }))
          : leaseRequests,
        signal,
        waitMs ?? (alone ? GATE_ALONE_WAIT_MS : GATE_SEMAPHORE_WAIT_MS),
      );
      if (signal?.aborted) throw new AcquireAborted();
      return lease;
    } catch (error) {
      await lease?.release();
      release?.();
      throw error;
    }
  };
  const runHolding = async (
    release: Release | undefined,
    lease: Lease | undefined,
  ): Promise<DeclaredGateRun> => {
    try {
      return await run(lease);
    } finally {
      await lease?.release();
      release?.();
    }
  };

  let first: DeclaredGateRun | undefined;
  let fault: GateFirstRun | undefined;
  let permit: Release | undefined;
  try {
    permit =
      localNames.length > 0
        ? await semaphores?.acquire(
            localNames,
            signal,
            waitMs ?? GATE_SEMAPHORE_WAIT_MS,
          )
        : undefined;
  } catch (error) {
    if (!(error instanceof AcquireTimeoutError)) throw error;
    fault = { summary: error.message, output: "" };
  }
  if (fault === undefined) {
    // A machine-wide lease wait timeout means another process holds the limit;
    // retrying acquireAll on the in-process pool cannot free an external holder.
    const firstLease = await acquireLeaseOrRelease(permit, false);
    first = await runHolding(permit, firstLease);
    if (!hostFault(first.res) || signal?.aborted) return first;
    const { summary, output, details } = first.check;
    fault = { summary, output, ...gateLoadOf(details) };
  }

  logger.warn(`[factory] gate ${gate.id}: ${fault.summary}; running it alone`);
  let release: Release | undefined;
  let aloneLease: Lease | undefined;
  try {
    release =
      localNames.length > 0
        ? await semaphores?.acquireAll(
            localNames,
            signal,
            waitMs ?? GATE_ALONE_WAIT_MS,
          )
        : undefined;
    aloneLease = await acquireLeaseOrRelease(release, true);
  } catch (error) {
    if (!(error instanceof AcquireTimeoutError) || !first) throw error;
    return {
      res: first.res,
      check: {
        ...first.check,
        summary: `${first.check.summary}; not run alone, its semaphores stayed busy`,
        details: {
          ...detailsOf(first.check),
          aloneRefused: error.message,
        },
      },
    };
  }
  const alone = await runHolding(release, aloneLease);
  return { res: alone.res, check: aloneCheck(alone.check, fault) };
}
