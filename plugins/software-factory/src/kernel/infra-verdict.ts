/**
 * Gate timeout and cannot-start adjudication: routes persistent infra gate
 * failures to a resumable infra turn, returning either a `red` verdict
 * (unstamped so normal gate adjudication runs) or an `infra` verdict stop.
 * Gate-start host faults share one turn and one cached verdict per launch epoch
 * (infra-fingerprint); gate timeouts and host kills go through the launch's
 * 3-strike fault policy (infra-gate-fault).
 */
import type { CheckResult } from "../core/checks/types.js";
import type { InfraCause, SessionRef } from "../harness/types.js";
import { runAgentTurn } from "./agent.js";
import {
  lastOwnerSession,
  resolveResumableSession,
} from "./architect-session.js";
import { formatStop } from "./cause.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import { clearGateFaults } from "./fault-policy.js";
import { resolveTurn } from "./flow-context-targets.js";
import type { TurnTarget } from "./flow-types.js";
import { newGateFailures } from "./gates.js";
import { applyInfraHandling } from "./infra-handling.js";
import {
  formatIncidentEvidence,
  infraTurnVars,
} from "./infra-incident-evidence.js";
import {
  clearHostEpoch,
  dropHostVerdictsExcept,
  gateFaultTarget,
  getHostVerdict,
  hostFaultFingerprint,
  rememberHostVerdict,
  singleFlightHostFault,
} from "./infra-fingerprint.js";
import type { HostFaultVerdict } from "./infra-fingerprint-types.js";
import { adjudicateGateFault } from "./infra-gate-fault.js";
import { clearInfraStamps, isLeaseWaitGate } from "./infra-gates.js";
import { generalOutcomeSchema } from "./outcome-schemas.js";
import { resolveRoleAlias } from "./role-alias.js";
import { InfraError, type InfraReport, readInfra } from "./infra.js";
import type {
  InfraAdjudicationResult,
  InfraIncident,
  KernelExceptionAdjudication,
} from "./infra-types.js";
import { hasStopFile } from "./launch-bounds.js";
import { integrationExclusive } from "./integration-lock.js";
import { MERGE_LEASE_PRIORITY } from "./next.js";
import type { KernelRuntime, StepRecord } from "./types.js";
import { isInfraCheck } from "./gate-predicates.js";

/** The infra turn's own records: the session its next turn resumes. */
function isInfraTurn(record: StepRecord): boolean {
  return record.step === "infra" && record.actor === "agent";
}

function infraTurnTarget(
  runtime: KernelRuntime,
  session: SessionRef | undefined,
): TurnTarget {
  reloadConfigsIfChanged(runtime);
  const step = runtime.configs.process.ingestion?.find(
    (entry) => entry.id === "infra",
  );
  const prompt = step?.prompt ?? "infra";
  const alias = resolveRoleAlias(
    step ?? runtime.configs.process.boundary.pm,
    runtime.configs.run.aliases,
  );
  if (alias === undefined) {
    throw new Error(
      "infra turn has no role alias: configure the infra step or boundary.pm",
    );
  }
  return {
    ...resolveTurn(runtime, prompt, alias, undefined, session),
    deliverable: step?.deliverable ?? "gate commands and incident verdict",
  };
}

async function runInfraIncidentTurn(
  runtime: KernelRuntime,
  iteration: number,
  evidence: string,
  lock: boolean,
  opts: { retryLostResume?: boolean; leasePriority?: number | undefined } = {},
) {
  const run = async () => {
    const records = await runtime.store.listRecords();
    const target = infraTurnTarget(
      runtime,
      lastOwnerSession(records, isInfraTurn),
    );
    const { session, dropped } = await resolveResumableSession(
      runtime,
      records,
      isInfraTurn,
      target,
      "the infra turn",
    );
    const baseRound =
      records.filter(
        (r) =>
          r.iteration === iteration &&
          r.step === "infra" &&
          r.actor === "agent",
      ).length + 1;
    const vars = infraTurnVars(runtime, iteration, evidence);
    const call = (
      resumed: SessionRef | undefined,
      round: number,
      priorSessionDropped: boolean,
    ) =>
      runAgentTurn(runtime, {
        target,
        cwd: runtime.paths.goalCheckout,
        meta: { iteration, step: "infra", round },
        vars,
        appendMessages: [runtime.prompts.render("infra-incident").trim()],
        expectation: "any",
        outcomeSchema: generalOutcomeSchema,
        session: resumed,
        leasePriority: opts.leasePriority ?? MERGE_LEASE_PRIORITY,
        ...(priorSessionDropped ? { priorSessionDropped: true } : {}),
        checks: [{ kind: "infra-incident" }],
      });
    let result = await call(session, baseRound, dropped !== undefined);
    const stop = result.record.stop;
    const lostResume =
      session !== undefined &&
      !result.outcome &&
      stop?.kind === "infra" &&
      stop.cause !== "overflow" &&
      stop.cause !== "lease-wait";
    if (lostResume && opts.retryLostResume !== false) {
      result = await call(undefined, baseRound + 1, true);
    }
    return result;
  };
  return lock ? integrationExclusive(runtime, run) : run();
}

function turnFailureCause(
  result: Awaited<ReturnType<typeof runInfraIncidentTurn>>,
): { cause: InfraCause; details: string } {
  const stop = result.record.stop;
  if (!result.outcome) {
    return {
      cause: stop?.kind === "infra" ? stop.cause : "crash",
      details: `infra incident turn produced no outcome (${formatStop(stop)})`,
    };
  }
  return {
    cause: "crash",
    details: `infra incident turn ended ${result.outcome.status}: ${result.outcome.summary}`,
  };
}

type InfraTurnOutcome =
  | { kind: "cancelled" }
  | { kind: "failed"; infra: NonNullable<InfraAdjudicationResult["infra"]> }
  | { kind: "red"; incident: InfraIncident }
  | { kind: "infra"; incident: InfraIncident };

function hostOutcome(cached: HostFaultVerdict): InfraTurnOutcome {
  return cached.incident.verdict === "red"
    ? { kind: "red", incident: cached.incident }
    : { kind: "infra", incident: cached.incident };
}

async function runInfraTurnOutcome(
  runtime: KernelRuntime,
  iteration: number,
  evidence: string,
  lock: boolean,
  fingerprint?: string,
  leasePriority?: number,
): Promise<InfraTurnOutcome> {
  const result = await runInfraIncidentTurn(
    runtime,
    iteration,
    evidence,
    lock,
    {
      leasePriority,
    },
  );
  if (!result.outcome && result.record.stop?.kind === "cancelled") {
    return { kind: "cancelled" };
  }
  if (!result.outcome || result.outcome.status !== "done") {
    return { kind: "failed", infra: turnFailureCause(result) };
  }
  let report: InfraReport | undefined;
  try {
    report = readInfra(runtime.store.goalDir);
  } catch (err) {
    if (err instanceof InfraError) {
      return {
        kind: "failed",
        infra: { cause: "crash", details: err.message },
      };
    }
    throw err;
  }
  const incident = report?.incident;
  if (!incident) {
    return {
      kind: "failed",
      infra: {
        cause: "crash",
        details: "infra incident turn wrote no incident verdict",
      },
    };
  }
  if (fingerprint !== undefined) {
    rememberHostVerdict(runtime, { fingerprint, incident });
  }
  return incident.verdict === "red"
    ? { kind: "red", incident }
    : { kind: "infra", incident };
}

async function settleInfraOutcome(
  outcome: InfraTurnOutcome,
  runtime: KernelRuntime,
  iteration: number,
  source: "checks" | "merge-checks" | "goal-head",
  worktree: string,
  checks: CheckResult[],
  red: CheckResult[],
  preexisting: ReadonlySet<string>,
  slug?: string,
  leasePriority?: number,
): Promise<InfraAdjudicationResult> {
  if (outcome.kind === "cancelled") {
    return { checks, cancelled: true };
  }
  if (outcome.kind === "failed") {
    return { checks, infra: outcome.infra };
  }
  if (outcome.kind === "red") {
    return {
      checks: clearInfraStamps(checks, new Set(red.map((check) => check.name))),
      incident: outcome.incident,
    };
  }
  const handled = await applyInfraHandling({
    runtime,
    iteration,
    source,
    ...(slug !== undefined ? { slug } : {}),
    worktree,
    checks,
    red,
    incident: outcome.incident,
    preexisting,
    leasePriority,
  });
  return {
    checks: handled.checks,
    incident: outcome.incident,
    ...(handled.infra ? { infra: handled.infra } : {}),
  };
}

function clearHealthyGates(
  runtime: KernelRuntime,
  checks: readonly CheckResult[],
): void {
  if (checks.length === 0) return;
  if (!checks.some((check) => !check.ok && isInfraCheck(check))) {
    clearHostEpoch(runtime);
  }
  const recovered = new Set(
    checks
      .filter((check) => check.ok || !isInfraCheck(check))
      .map((check) => check.name),
  );
  clearGateFaults(runtime, recovered);
}

/**
 * Routes persistent gate timeouts and cannot-start failures to the infra
 * agent. A `red` verdict clears any infra stamp so normal gate adjudication
 * runs; an `infra` verdict preserves the infra stamp and returns an infra
 * stop without parking `"gate could not start"`.
 */
export async function adjudicateInfraChecks(
  runtime: KernelRuntime,
  iteration: number,
  source: "checks" | "merge-checks" | "goal-head",
  worktree: string,
  checks: CheckResult[],
  preexisting: ReadonlySet<string>,
  opts: {
    slug?: string;
    round?: number;
    lock: boolean;
    leasePriority?: number;
  },
): Promise<InfraAdjudicationResult> {
  const stopped = hasStopFile(runtime);
  if (!stopped) clearHealthyGates(runtime, checks);
  const red = newGateFailures(checks, preexisting);
  if (red.length === 0 || !red.every(isInfraCheck) || stopped) {
    return { checks };
  }
  // A gate that never got its capacity ran nothing: no agent judges it and no strike counts.
  const waited = red.filter(isLeaseWaitGate);
  if (waited.length > 0) {
    return {
      checks,
      infra: {
        cause: "lease-wait",
        details: waited
          .map((check) => `${check.name}: ${check.summary}`)
          .join("; "),
      },
    };
  }
  const evidence = formatIncidentEvidence(runtime, source, worktree, red, opts);
  const settle = (outcome: InfraTurnOutcome) =>
    settleInfraOutcome(
      outcome,
      runtime,
      iteration,
      source,
      worktree,
      checks,
      red,
      preexisting,
      opts.slug,
      opts.leasePriority,
    );
  const fingerprint = hostFaultFingerprint(red);
  if (fingerprint) {
    const cached = getHostVerdict(runtime, fingerprint);
    if (cached) return settle(hostOutcome(cached));
    dropHostVerdictsExcept(runtime, fingerprint);
    const outcome = await singleFlightHostFault(
      runtime,
      `${fingerprint}|${opts.lock ? "lock" : "contained"}`,
      async (): Promise<InfraTurnOutcome> => {
        const turn = async (): Promise<InfraTurnOutcome> => {
          const raced = getHostVerdict(runtime, fingerprint);
          if (raced) return hostOutcome(raced);
          return runInfraTurnOutcome(
            runtime,
            iteration,
            evidence,
            false,
            fingerprint,
            opts.leasePriority,
          );
        };
        return opts.lock ? integrationExclusive(runtime, turn) : turn();
      },
    );
    return settle(outcome);
  }
  const gateFault = gateFaultTarget(red);
  if (gateFault) {
    return adjudicateGateFault({
      runtime,
      checks,
      red,
      target: gateFault.target,
      signature: gateFault.signature,
      runTurn: () =>
        runInfraTurnOutcome(
          runtime,
          iteration,
          evidence,
          opts.lock,
          undefined,
          opts.leasePriority,
        ),
      settle,
    });
  }
  return settle(
    await runInfraTurnOutcome(
      runtime,
      iteration,
      evidence,
      opts.lock,
      undefined,
      opts.leasePriority,
    ),
  );
}

export async function adjudicateKernelException(
  runtime: KernelRuntime,
  iteration: number,
  evidence: string,
): Promise<KernelExceptionAdjudication> {
  const result = await runInfraIncidentTurn(
    runtime,
    iteration,
    evidence,
    true,
    {
      retryLostResume: false,
    },
  );
  if (!result.outcome && result.record.stop?.kind === "cancelled") {
    return { cancelled: true };
  }
  if (!result.outcome || result.outcome.status !== "done") {
    return { infra: turnFailureCause(result) };
  }
  let report: InfraReport | undefined;
  try {
    report = readInfra(runtime.store.goalDir);
  } catch (err) {
    if (err instanceof InfraError) {
      return { infra: { cause: "crash", details: err.message } };
    }
    throw err;
  }
  const incident = report?.incident;
  if (!incident) {
    return {
      infra: {
        cause: "crash",
        details: "infra turn wrote no incident verdict",
      },
    };
  }
  return { incident };
}
