/**
 * The rerun-alone rule: a gate that timed out, could not start or was killed by
 * the host says nothing about the tree yet. It runs once more holding every slot
 * of its semaphores, and only that run is adjudicated.
 */
import type { CheckResult } from "../core/checks/types.js";
import { hasResourceMinimum } from "../core/lease-resources.js";
import type { LeaseLostError } from "../core/lease-store-errors.js";
import {
  acquireLease,
  LeaseAbortedError,
  LeaseImpossibleMinimumError,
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
import type { ProcessResult } from "../core/types.js";
import type { GateLeaseRequest } from "./gate-lease-request.js";
import { gateLoadNote, gateLoadOf } from "./gate-load.js";
import type {
  DeclaredGateRun,
  GateFirstRun,
  GateLeaseOptions,
} from "./gates-types.js";
import { gateWaitInfraCheck } from "./gates-normalise.js";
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

/** Keeps a host-faulted first run when the alone run could not get every slot. */
function aloneRefusedResult(
  first: DeclaredGateRun,
  error: AcquireTimeoutError,
): DeclaredGateRun {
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

/** Builds the infra result for a lease lost while a gate was acquiring or running. */
function leaseLostRun(
  gate: Pick<GateConfig, "id">,
  error: LeaseLostError,
  result?: DeclaredGateRun,
): DeclaredGateRun {
  const infra = gateWaitInfraCheck(gate, error);
  const res: ProcessResult =
    result === undefined
      ? {
          code: null,
          stdout: "",
          stderr: error.message,
          timedOut: false,
          aborted: true,
          durationMs: 0,
        }
      : { ...result.res, timedOut: false, aborted: true };
  // An unreaped command group stays on the check: the gate's evidence is incomplete.
  const cleanup = result && detailsOf(result.check).cleanup;
  return {
    res,
    ...(result?.runBudget !== undefined ? { runBudget: result.runBudget } : {}),
    check:
      result === undefined
        ? infra
        : {
            ...infra,
            output: result.check.output,
            ...(cleanup !== undefined
              ? { details: { ...detailsOf(infra), cleanup } }
              : {}),
          },
  };
}

/** Maps a gate's declared semaphores to lease requests with their config scope. */
function gateLeaseRequests(
  names: readonly string[],
  semaphores: Semaphores | undefined,
  options: Exclude<GateLeaseOptions, GateLeaseRequest> | undefined,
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

function isGateLeaseRequest(
  options: GateLeaseOptions | undefined,
): options is GateLeaseRequest {
  return (
    typeof options === "object" && options !== null && "semaphores" in options
  );
}

/** The gate's resolved lease request, from config when supplied, else from its declared fields. */
function gateLeaseFor(
  gate: Pick<GateConfig, "id" | "semaphores" | "minimum">,
  semaphores: Semaphores | undefined,
  options: GateLeaseOptions | undefined,
): GateLeaseRequest {
  if (isGateLeaseRequest(options)) return options;
  const minimum = hasResourceMinimum(gate.minimum) ? gate.minimum : undefined;
  return {
    semaphores: gateLeaseRequests(gate.semaphores ?? [], semaphores, options),
    ...(minimum !== undefined ? { minimum } : {}),
  };
}

/** Snapshot of a gate's declared semaphores when a lease wait or minimum fails. */
function semaphoreSnapshot(
  request: GateLeaseRequest,
  error: LeaseWaitTimeoutError | LeaseImpossibleMinimumError,
) {
  const holds: readonly {
    semaphores: readonly { name: string; allSlots?: boolean }[];
  }[] = error instanceof LeaseWaitTimeoutError ? error.status.holds : [];
  return request.semaphores.map(({ name, max }) => {
    const matching = holds.filter((hold) =>
      hold.semaphores.some((sem) => sem.name === name),
    );
    const exclusive = matching.some((hold) =>
      hold.semaphores.some((sem) => sem.name === name && sem.allSlots === true),
    );
    return {
      name,
      held: exclusive ? Math.max(matching.length, max) : matching.length,
      max,
    };
  });
}

/** Acquires the machine-wide lease for a gate, translating wait faults into semaphore errors. */
async function acquireGateLease(
  request: GateLeaseRequest,
  signal: AbortSignal | undefined,
  waitMs: number,
  onLeaseLost?: (error: LeaseLostError) => void,
): Promise<Lease | undefined> {
  if (request.semaphores.length === 0 && !hasResourceMinimum(request.minimum)) {
    return undefined;
  }
  try {
    return await acquireLease(
      {
        semaphores: request.semaphores,
        ...(hasResourceMinimum(request.minimum)
          ? { minimum: request.minimum }
          : {}),
        priority: 0,
        waitLimitMs: waitMs,
      },
      {
        signal,
        writeLeaseFile: true,
        ...(onLeaseLost !== undefined ? { onLeaseLost } : {}),
      },
    );
  } catch (error) {
    if (error instanceof LeaseAbortedError) throw new AcquireAborted();
    if (
      error instanceof LeaseWaitTimeoutError ||
      error instanceof LeaseImpossibleMinimumError
    ) {
      const snapshot = semaphoreSnapshot(request, error);
      const named = snapshot
        .map(({ name, held, max }) => `${name}: ${held}/${max}`)
        .join(", ");
      const message =
        named === "" ? error.message : `${error.message} (${named})`;
      throw new AcquireTimeoutError(waitMs, snapshot, message);
    }
    throw error;
  }
}

type FirstAttempt =
  | { done: true; result: DeclaredGateRun }
  | { done: false; first: DeclaredGateRun | undefined; fault: GateFirstRun };

/**
 * First run under the normal permits. A semaphore wait timeout becomes the
 * fault for a run alone; a timeout while holding the lease propagates, since
 * retrying acquireAll on the in-process pool cannot free an external holder.
 */
async function firstAttempt(
  names: readonly string[],
  semaphores: Semaphores | undefined,
  signal: AbortSignal | undefined,
  waitMs: number | undefined,
  holding: (release: Release | undefined) => Promise<DeclaredGateRun>,
): Promise<FirstAttempt> {
  let permit: Release | undefined;
  try {
    permit = await semaphores?.acquire(
      names,
      signal,
      waitMs ?? GATE_SEMAPHORE_WAIT_MS,
    );
  } catch (error) {
    if (!(error instanceof AcquireTimeoutError)) throw error;
    return {
      done: false,
      first: undefined,
      fault: { summary: error.message, output: "" },
    };
  }
  const first = await holding(permit);
  if (!hostFault(first.res) || signal?.aborted) {
    return { done: true, result: first };
  }
  const { summary, output, details } = first.check;
  return {
    done: false,
    first,
    fault: { summary, output, ...gateLoadOf(details) },
  };
}

/**
 * Runs `run` holding the gate's semaphores (both in-process and machine-wide)
 * and resource minimum, and once more holding all of them when the host failed
 * the first run or the in-process semaphore wait was refused. A first run that
 * cannot be repeated alone keeps its own result; a gate that never ran at all
 * rejects with AcquireTimeoutError. `waitMs` overrides both semaphore wait
 * bounds.
 */
export async function runGateHolding(
  gate: Pick<GateConfig, "id" | "semaphores" | "minimum">,
  semaphores: Semaphores | undefined,
  signal: AbortSignal | undefined,
  waitMs: number | undefined,
  run: (lease?: Lease, signal?: AbortSignal) => Promise<DeclaredGateRun>,
  leaseOptions?: GateLeaseOptions,
): Promise<DeclaredGateRun> {
  const names = gate.semaphores ?? [];
  const leaseRequest = gateLeaseFor(gate, semaphores, leaseOptions);
  const aloneRequest: GateLeaseRequest = {
    ...leaseRequest,
    semaphores: leaseRequest.semaphores.map((sem) => ({
      ...sem,
      allSlots: true,
    })),
  };
  const holding = async (
    release: Release | undefined,
    alone: boolean,
  ): Promise<DeclaredGateRun> => {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let lease: Lease | undefined;
    let lost: LeaseLostError | undefined;
    try {
      // A grant can land in the abort's tick; spawning now would outlive the reap.
      if (signal?.aborted) throw new AcquireAborted();
      try {
        lease = await acquireGateLease(
          alone ? aloneRequest : leaseRequest,
          controller.signal,
          waitMs ?? (alone ? GATE_ALONE_WAIT_MS : GATE_SEMAPHORE_WAIT_MS),
          (error) => {
            lost = error;
            controller.abort();
          },
        );
      } catch (error) {
        if (
          error instanceof AcquireAborted &&
          lost !== undefined &&
          !signal?.aborted
        ) {
          return leaseLostRun(gate, lost);
        }
        throw error;
      }
      if (signal?.aborted) throw new AcquireAborted();
      if (lost !== undefined) return leaseLostRun(gate, lost);
      const result = await run(lease, controller.signal);
      return lost !== undefined ? leaseLostRun(gate, lost, result) : result;
    } finally {
      await lease?.release();
      release?.();
      signal?.removeEventListener("abort", onAbort);
    }
  };

  const attempt = await firstAttempt(
    names,
    semaphores,
    signal,
    waitMs,
    (release) => holding(release, false),
  );
  if (attempt.done) return attempt.result;
  const { first, fault } = attempt;

  logger.warn(`[factory] gate ${gate.id}: ${fault.summary}; running it alone`);
  let release: Release | undefined;
  try {
    release = await semaphores?.acquireAll(
      names,
      signal,
      waitMs ?? GATE_ALONE_WAIT_MS,
    );
  } catch (error) {
    if (!(error instanceof AcquireTimeoutError) || !first) throw error;
    return aloneRefusedResult(first, error);
  }
  let alone: DeclaredGateRun;
  try {
    alone = await holding(release, true);
  } catch (error) {
    if (!(error instanceof AcquireTimeoutError) || !first) throw error;
    return aloneRefusedResult(first, error);
  }
  return { res: alone.res, check: aloneCheck(alone.check, fault) };
}
