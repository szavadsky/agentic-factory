/**
 * Applies the unified goal-persisted fault policy to gate timeouts and host
 * kills inside `adjudicateInfraChecks`: retries twice with growing bounded
 * pauses, consults the infra agent once on the third identical fault, holds
 * concurrent callers while that consult is in flight, marks the faulting gate
 * down with one operator message when unfixed. The gate timeout/kill streak
 * and down mark persist in the goal's gate fault store across relaunches.
 */
import type { CheckResult } from "../core/checks/types.js";
import { LeaseAbortedError } from "../core/lease-store.js";
import { errorMessage } from "../core/text.js";
import {
  FAULT_INFRA_AGENT_THRESHOLD,
  FAULT_RETRY_COUNT,
  type FaultTarget,
  finishFaultConsult,
  markFaultDown,
  recordFault,
  resetFaultAfterFix,
  waitForFaultConsult,
} from "./fault-policy.js";
import { infraStopCause } from "./infra-gates.js";
import type { InfraAdjudicationResult, InfraIncident } from "./infra-types.js";
import {
  hasStopFile,
  infraWaitLimitMessage,
  waitInfraBackoff,
} from "./launch-bounds.js";
import type { KernelRuntime } from "./types.js";

type GateFaultTurnOutcome =
  | { kind: "cancelled" }
  | { kind: "failed"; infra: NonNullable<InfraAdjudicationResult["infra"]> }
  | { kind: "red"; incident: InfraIncident }
  | { kind: "infra"; incident: InfraIncident };

interface GateFaultOptions {
  runtime: KernelRuntime;
  checks: CheckResult[];
  red: CheckResult[];
  target: string;
  signature: string;
  runTurn: () => Promise<GateFaultTurnOutcome>;
  settle: (outcome: GateFaultTurnOutcome) => Promise<InfraAdjudicationResult>;
}

async function runGateFaultConsult(
  opts: GateFaultOptions,
  fault: FaultTarget,
): Promise<InfraAdjudicationResult> {
  const { runtime, target } = opts;
  try {
    let outcome: GateFaultTurnOutcome;
    try {
      outcome = await opts.runTurn();
    } catch (err) {
      markFaultDown(
        runtime,
        fault,
        `infra adjudication threw after ${FAULT_INFRA_AGENT_THRESHOLD} identical gate faults: ${errorMessage(err)}`,
      );
      throw err;
    }
    // A consult that only waited for capacity decided nothing, like a cancelled one.
    if (
      outcome.kind === "cancelled" ||
      (outcome.kind === "failed" && outcome.infra.cause === "lease-wait")
    ) {
      finishFaultConsult(runtime, "gate", target, "cancelled");
      return opts.settle(outcome);
    }
    if (outcome.kind === "failed") {
      markFaultDown(
        runtime,
        fault,
        `infra adjudication failed after ${FAULT_INFRA_AGENT_THRESHOLD} identical gate faults: ${outcome.infra.details ?? outcome.infra.cause}`,
      );
      return opts.settle(outcome);
    }
    if (outcome.kind === "red") {
      resetFaultAfterFix(runtime, "gate", target);
      return opts.settle(outcome);
    }
    const settled = await opts.settle(outcome);
    // Nor did a retried gate that never got its capacity.
    if (settled.infra?.cause === "lease-wait") {
      finishFaultConsult(runtime, "gate", target, "cancelled");
      return settled;
    }
    if (outcome.incident.handling === "retry" && !settled.infra) {
      resetFaultAfterFix(runtime, "gate", target);
      return settled;
    }
    if (outcome.incident.handling === "ignore" && !settled.infra) {
      finishFaultConsult(runtime, "gate", target, "fixed");
      return settled;
    }
    markFaultDown(
      runtime,
      fault,
      `no fix after ${FAULT_INFRA_AGENT_THRESHOLD} identical gate faults (verdict: ${outcome.incident.verdict}, handling: ${outcome.incident.handling ?? "none"})`,
    );
    return settled;
  } catch (error) {
    // The launch's abort ended a retried gate: the consult is not spent.
    if (error instanceof LeaseAbortedError) {
      finishFaultConsult(runtime, "gate", target, "cancelled");
    }
    throw error;
  } finally {
    // Safeguard against an unexpected throw (e.g. handling I/O) stranding waiters.
    finishFaultConsult(runtime, "gate", target, "down");
  }
}

/** Adjudicates a gate timeout or host kill through the shared 3-strike fault policy. */
export async function adjudicateGateFault(
  opts: GateFaultOptions,
): Promise<InfraAdjudicationResult> {
  const { runtime, checks, red, target, signature } = opts;
  const fault: FaultTarget = { kind: "gate", target, signature };
  const cause = infraStopCause(red);
  const decision = recordFault(runtime, fault);

  if (decision.action === "retry") {
    const waited = await waitInfraBackoff(
      runtime,
      decision.delayMs,
      runtime.sleep,
    );
    const details =
      waited === "limit"
        ? infraWaitLimitMessage(runtime)
        : `gate fault retry ${decision.attempt}/${FAULT_RETRY_COUNT}: ${target} (${red.map((check) => check.summary).join(", ")})`;
    return { checks, infra: { cause, details } };
  }

  if (decision.action === "wait") {
    const outcome = await waitForFaultConsult(runtime, "gate", target);
    if (outcome === "cancelled") {
      if (runtime.signals?.aborted || hasStopFile(runtime))
        return { checks, cancelled: true };
      const details = `gate "${target}": the infra consult only waited for capacity`;
      return { checks, infra: { cause: "lease-wait", details } };
    }
    const details =
      outcome === "fixed"
        ? `gate fault fixed during concurrent infra consult: ${target}`
        : `gate "${target}" is marked down for this launch`;
    return { checks, infra: { cause, details } };
  }

  if (decision.action === "mark-down") {
    return { checks, infra: { cause, details: decision.reason } };
  }

  if (hasStopFile(runtime)) {
    finishFaultConsult(runtime, "gate", target, "cancelled");
    return { checks };
  }

  return runGateFaultConsult(opts, fault);
}
