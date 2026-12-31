/**
 * A gate runs holding one machine-wide lease: a permit of each semaphore it
 * declares and its resource minimum, granted together by priority. A run the
 * host failed (wall timeout, cannot start, killed) says nothing about the tree
 * yet, so it runs once more holding every permit of those semaphores, and only
 * that run is adjudicated.
 */
import type { CheckResult } from "../core/checks/types.js";
import { currentLeaseTokens } from "../core/lease-context.js";
import { resolveLeasePriority } from "../core/lease-priority.js";
import { hasResourceMinimum } from "../core/lease-resources.js";
import type { LeaseLostError } from "../core/lease-store-errors.js";
import { MACHINE_LEASE_SCOPE } from "../core/lease-store-queue.js";
import {
  acquireLease,
  LeaseAbortedError,
  LeaseImpossibleMinimumError,
  LeaseTierOrderError,
  LeaseWaitTimeoutError,
} from "../core/lease-store.js";
import type {
  Lease,
  LeaseSemaphoreRequest,
} from "../core/lease-store-types.js";
import { logger } from "../core/logger.js";
import { GATE_SEMAPHORE_TIER } from "../core/semaphores-types.js";
import { AcquireAborted } from "../core/semaphores.js";
import { DEFAULT_GATE_LEASE_WAIT_MS } from "../core/test-workers.js";
import type { ProcessResult } from "../core/types.js";
import type { GateLeaseRequest } from "./gate-lease-request.js";
import { gateLoadNote, gateLoadOf } from "./gate-load.js";
import { GateLeaseWaitError } from "./gate-lease-wait-error.js";
import {
  checkGateWaitMs,
  GATE_QUEUE_WAIT_MS_DETAIL,
  gateTimingDetails,
} from "./gate-timing.js";
import type {
  DeclaredGateRun,
  GateFirstRun,
  GateLeaseOptions,
  SemaphoreLimits,
} from "./gates-types.js";
import { gateWaitInfraCheck } from "./gates-normalise.js";
import { hostFault } from "./infra-gates.js";
import type { GateConfig } from "./types.js";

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

/** The kernel's own lease waits join the command's queue time, apart from its run time. */
function withQueueWait(
  run: DeclaredGateRun,
  queuedMs: number,
): DeclaredGateRun {
  if (queuedMs === 0) return run;
  const details = detailsOf(run.check);
  const waited = checkGateWaitMs(run.check) ?? 0;
  return {
    ...run,
    check: {
      ...run.check,
      details: { ...details, [GATE_QUEUE_WAIT_MS_DETAIL]: waited + queuedMs },
    },
  };
}

/** Keeps a host-faulted first run when the alone run could not get every permit. */
function aloneRefusedResult(
  first: DeclaredGateRun,
  error: GateLeaseWaitError,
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
            details: {
              ...detailsOf(infra),
              ...gateTimingDetails(result.check.details),
              ...(cleanup !== undefined ? { cleanup } : {}),
            },
          },
  };
}

/** Maps a gate's declared semaphores to lease requests with their config scope. */
function gateLeaseRequests(
  names: readonly string[],
  semaphores: SemaphoreLimits | undefined,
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
      tier: GATE_SEMAPHORE_TIER,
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
  gate: Pick<GateConfig, "id" | "semaphores" | "minimum" | "waitSec">,
  semaphores: SemaphoreLimits | undefined,
  options: GateLeaseOptions | undefined,
): GateLeaseRequest {
  if (isGateLeaseRequest(options))
    return {
      ...options,
      semaphores: options.semaphores.map((semaphore) => ({
        ...semaphore,
        tier: semaphore.tier ?? GATE_SEMAPHORE_TIER,
      })),
    };
  const minimum = hasResourceMinimum(gate.minimum) ? gate.minimum : undefined;
  return {
    semaphores: gateLeaseRequests(gate.semaphores ?? [], semaphores, options),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(gate.waitSec !== undefined ? { waitMs: gate.waitSec * 1000 } : {}),
  };
}

/** What each requested semaphore held when a lease wait or minimum failed. */
function semaphoreSnapshot(
  request: GateLeaseRequest,
  error: LeaseWaitTimeoutError | LeaseImpossibleMinimumError,
) {
  const holds: readonly {
    semaphores: readonly {
      name: string;
      scope?: string | undefined;
      allSlots?: boolean;
    }[];
  }[] = error instanceof LeaseWaitTimeoutError ? error.status.holds : [];
  return request.semaphores.map((requestItem) => {
    const scope = requestItem.scope ?? MACHINE_LEASE_SCOPE;
    const matching = holds.filter((hold) =>
      hold.semaphores.some(
        (sem) =>
          (sem.scope ?? MACHINE_LEASE_SCOPE) === scope &&
          sem.name === requestItem.name,
      ),
    );
    const exclusive = matching.some((hold) =>
      hold.semaphores.some(
        (sem) =>
          (sem.scope ?? MACHINE_LEASE_SCOPE) === scope &&
          sem.name === requestItem.name &&
          sem.allSlots === true,
      ),
    );
    return {
      scope,
      name: requestItem.name,
      held: exclusive
        ? Math.max(matching.length, requestItem.max)
        : matching.length,
      max: requestItem.max,
    };
  });
}

/** Acquires a gate's lease; undefined when the gate declares no limit. */
async function acquireGateLease(
  request: GateLeaseRequest,
  signal: AbortSignal | undefined,
  waitMs: number,
  priority: number,
  onLeaseLost: (error: LeaseLostError) => void,
): Promise<Lease | undefined> {
  if (request.semaphores.length === 0 && !hasResourceMinimum(request.minimum)) {
    return undefined;
  }
  const outerTokens = currentLeaseTokens();
  try {
    return await acquireLease(
      {
        semaphores: request.semaphores,
        ...(hasResourceMinimum(request.minimum)
          ? { minimum: request.minimum }
          : {}),
        priority,
        waitLimitMs: waitMs,
      },
      {
        signal,
        writeLeaseFile: true,
        onLeaseLost,
        ...(outerTokens.length > 0 ? { outerTokens: [...outerTokens] } : {}),
      },
    );
  } catch (error) {
    if (error instanceof LeaseAbortedError) throw new AcquireAborted();
    if (error instanceof LeaseTierOrderError) {
      throw new GateLeaseWaitError(error.message, { cause: error });
    }
    if (
      error instanceof LeaseWaitTimeoutError ||
      error instanceof LeaseImpossibleMinimumError
    ) {
      const named = semaphoreSnapshot(request, error)
        .map(({ scope, name, held, max }) => `${scope}:${name}: ${held}/${max}`)
        .join(", ");
      throw new GateLeaseWaitError(
        named === "" ? error.message : `${error.message} (${named})`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * Runs `run` under the gate's lease, and once more holding every permit of its
 * semaphores (one an outer lease already holds stays covered) when the host
 * failed the first run. A first run that cannot be
 * repeated alone keeps its own result; a gate that never ran rejects with
 * GateLeaseWaitError. `waitMs` overrides the gate's configured wait limit.
 */
export async function runGateHolding(
  gate: Pick<GateConfig, "id" | "semaphores" | "minimum" | "waitSec">,
  semaphores: SemaphoreLimits | undefined,
  signal: AbortSignal | undefined,
  waitMs: number | undefined,
  run: (lease?: Lease, signal?: AbortSignal) => Promise<DeclaredGateRun>,
  leaseOptions?: GateLeaseOptions,
  leasePriority?: number,
): Promise<DeclaredGateRun> {
  const priority = resolveLeasePriority(leasePriority);
  const leaseRequest = gateLeaseFor(gate, semaphores, leaseOptions);
  let queuedMs = 0;
  const holding = async (
    request: GateLeaseRequest,
  ): Promise<DeclaredGateRun> => {
    // A grant can land in the abort's tick; spawning now would outlive the reap.
    if (signal?.aborted) throw new AcquireAborted();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let lease: Lease | undefined;
    let lost: LeaseLostError | undefined;
    const waitStart = performance.now();
    try {
      try {
        lease = await acquireGateLease(
          request,
          controller.signal,
          waitMs ?? request.waitMs ?? DEFAULT_GATE_LEASE_WAIT_MS,
          priority,
          (error) => {
            lost = error;
            controller.abort();
          },
        );
        queuedMs += lease?.waitMs ?? 0;
      } catch (error) {
        const elapsed = Math.max(0, Math.round(performance.now() - waitStart));
        if (error instanceof GateLeaseWaitError) {
          queuedMs += elapsed;
          error.waitedMs = queuedMs;
          throw error;
        }
        if (
          error instanceof AcquireAborted &&
          lost !== undefined &&
          !signal?.aborted
        ) {
          queuedMs += elapsed;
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
      signal?.removeEventListener("abort", onAbort);
    }
  };

  const first = await holding(leaseRequest);
  if (!hostFault(first.res) || signal?.aborted)
    return withQueueWait(first, queuedMs);
  const { summary, output, details } = first.check;
  const fault: GateFirstRun = { summary, output, ...gateLoadOf(details) };

  logger.warn(`[factory] gate ${gate.id}: ${fault.summary}; running it alone`);
  let alone: DeclaredGateRun;
  try {
    alone = await holding({
      ...leaseRequest,
      semaphores: leaseRequest.semaphores.map((sem) => ({
        ...sem,
        allSlots: true,
      })),
    });
  } catch (error) {
    if (!(error instanceof GateLeaseWaitError)) throw error;
    return withQueueWait(aloneRefusedResult(first, error), queuedMs);
  }
  return withQueueWait(
    { res: alone.res, check: aloneCheck(alone.check, fault) },
    queuedMs,
  );
}
