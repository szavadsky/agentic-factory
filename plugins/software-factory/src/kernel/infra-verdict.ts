/**
 * Gate timeout and cannot-start adjudication: routes persistent infra gate
 * failures to a resumable infra turn, returning either a `red` verdict
 * (unstamped so normal gate adjudication runs) or an `infra` verdict stop.
 * Gate-start host faults share one turn and one cached verdict per launch epoch (infra-fingerprint); timeouts keep per-task turns.
 */
import fs from "node:fs";
import type { CheckResult } from "../core/checks/types.js";
import type { InfraCause, SessionRef } from "../harness/types.js";
import { runAgentTurn } from "./agent.js";
import { resumableSession } from "./architect-session.js";
import { formatStop } from "./cause.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import { resolveTurn } from "./flow-context-targets.js";
import type { TurnTarget } from "./flow-types.js";
import {
  ledgerCheckIdentities,
  recordGateFlips,
} from "./gate-identity-ledger.js";
import type { GateFailureIdentity } from "./gate-identity-ledger-types.js";
import {
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  newGateFailures,
  runGates,
} from "./gates.js";
import { gateFlakeTests } from "./gates.js";
import { applyInfraHandling } from "./infra-handling.js";
import {
  formatIncidentEvidence,
  infraTurnVars,
  validateInfraIncident,
} from "./infra-incident-evidence.js";
import {
  clearHostEpoch,
  dropHostVerdictsExcept,
  getHostVerdict,
  hostFaultFingerprint,
  rememberHostVerdict,
  singleFlightHostFault,
} from "./infra-fingerprint.js";
import type { HostFaultVerdict } from "./infra-fingerprint-types.js";
import { clearInfraStamps, markInfraGates } from "./infra-gates.js";
import { appendGateFlake } from "./record.js";
import { generalOutcomeSchema } from "./outcome-schemas.js";
import { resolveRoleAlias } from "./role-alias.js";
import { InfraError, type InfraReport, readInfra } from "./infra.js";
import type {
  InfraAdjudicationResult,
  InfraIncident,
  KernelExceptionAdjudication,
} from "./infra-types.js";
import { hasStopFile } from "./launch-bounds.js";
import {
  integrationExclusive,
  runContainedBoundaryTurn,
} from "./integration-lock.js";
import type { KernelRuntime, StepRecord } from "./types.js";

function infraTurnTarget(runtime: KernelRuntime): TurnTarget {
  reloadConfigsIfChanged(runtime);
  const step = runtime.configs.process.ingestion?.find(
    (entry) => entry.id === "infra",
  );
  const prompt = step?.prompt ?? "infra";
  const alias =
    resolveRoleAlias(step ?? {}, runtime.configs.run.aliases) ?? "pm";
  return {
    ...resolveTurn(runtime, prompt, alias, undefined),
    deliverable: step?.deliverable ?? "gate commands and incident verdict",
  };
}

async function infraResumableSession(
  runtime: KernelRuntime,
  records: readonly StepRecord[],
  target: TurnTarget,
): Promise<SessionRef | undefined> {
  const session = await resumableSession(
    runtime,
    records,
    (record) => record.step === "infra" && record.actor === "agent",
    target,
    "the infra turn",
  );
  if (session?.dir !== undefined && !fs.existsSync(session.dir)) {
    return undefined;
  }
  return session;
}

async function runInfraIncidentTurn(
  runtime: KernelRuntime,
  iteration: number,
  evidence: string,
  lock: boolean,
  opts: { retryLostResume?: boolean } = {},
) {
  const run = async () => {
    const target = infraTurnTarget(runtime);
    const records = await runtime.store.listRecords();
    const session = await infraResumableSession(runtime, records, target);
    const baseRound =
      records.filter(
        (r) =>
          r.iteration === iteration &&
          r.step === "infra" &&
          r.actor === "agent",
      ).length + 1;
    const vars = infraTurnVars(runtime, iteration, evidence);
    const call = (resumed: SessionRef | undefined, round: number) =>
      runContainedBoundaryTurn(
        runtime,
        { iteration, step: "infra" as const },
        () =>
          runAgentTurn(runtime, {
            target,
            cwd: runtime.paths.goalCheckout,
            meta: { iteration, step: "infra", round },
            vars,
            expectation: "any",
            outcomeSchema: generalOutcomeSchema,
            session: resumed,
            validate: validateInfraIncident(runtime),
          }),
      );
    let result = await call(session, baseRound);
    const stop = result.record.stop;
    const lostResume =
      session !== undefined &&
      !result.outcome &&
      stop?.kind === "infra" &&
      stop.cause !== "overflow";
    if (lostResume && opts.retryLostResume !== false) {
      result = await call(undefined, baseRound + 1);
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

/** Flip identities for flaky quarantine; incomplete evidence cannot name one. */
export function flakeFlipIdentities(
  checks: readonly CheckResult[],
): GateFailureIdentity[] {
  return checks.flatMap((check) =>
    isIncompleteGateEvidence(check) || isCleanupUnresolved(check)
      ? []
      : ledgerCheckIdentities(check),
  );
}

/**
 * Re-runs a subset of gates once on the same tree, recording a `gate-flake`
 * when any flips green. Timed-out targets keep their fresh result even if the
 * retry also ends in infra; normal red targets keep their original red if the
 * re-run hits infra.
 */
export async function rerunGateSubset(
  runtime: KernelRuntime,
  cwd: string,
  tree: string,
  checks: CheckResult[],
  targets: ReadonlySet<string>,
  opts: {
    meta?: {
      iteration: number;
      slug: string;
      round: number;
      architect?: string;
    };
    replaceInfraFor?: ReadonlySet<string>;
  } = {},
): Promise<CheckResult[]> {
  if (targets.size === 0) return checks;
  const rerun = await runGates(runtime, cwd, { only: targets });
  markInfraGates(rerun);
  const fresh = new Map(rerun.map((check) => [check.name, check]));
  const flipped = checks.filter((check) => {
    const freshCheck = fresh.get(check.name);
    return (
      targets.has(check.name) &&
      !isCleanupUnresolved(check) &&
      !check.ok &&
      freshCheck !== undefined &&
      freshCheck.ok &&
      !isCleanupUnresolved(freshCheck) &&
      !isInfraCheck(freshCheck)
    );
  });
  if (flipped.length > 0 && opts.meta) {
    await appendGateFlake(runtime.store, opts.meta, {
      tree,
      flakes: flipped.map((check) => ({
        gate: check.name,
        tests: gateFlakeTests(check),
      })),
      checks: flipped,
    });
  }
  if (flipped.length > 0) {
    await recordGateFlips(
      runtime.store,
      flakeFlipIdentities(flipped),
      opts.meta ? { meta: opts.meta } : {},
    );
  }
  return checks.map((check) => {
    const next = fresh.get(check.name);
    if (!next) return check;
    if (
      !next.ok &&
      isInfraCheck(next) &&
      !opts.replaceInfraFor?.has(check.name)
    ) {
      return check;
    }
    return next;
  });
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
): Promise<InfraTurnOutcome> {
  const result = await runInfraIncidentTurn(runtime, iteration, evidence, lock);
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
  });
  return {
    checks: handled.checks,
    incident: outcome.incident,
    ...(handled.infra ? { infra: handled.infra } : {}),
  };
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
  opts: { slug?: string; round?: number; lock: boolean },
): Promise<InfraAdjudicationResult> {
  const red = newGateFailures(checks, preexisting);
  const stopped = hasStopFile(runtime);
  if (red.length === 0 || !red.every(isInfraCheck) || stopped) {
    if (
      !stopped &&
      checks.length > 0 &&
      !checks.some((check) => !check.ok && isInfraCheck(check))
    ) {
      clearHostEpoch(runtime);
    }
    return { checks };
  }
  const fingerprint = hostFaultFingerprint(red);
  if (fingerprint) {
    const cached = getHostVerdict(runtime, fingerprint);
    if (cached) {
      return settleInfraOutcome(
        hostOutcome(cached),
        runtime,
        iteration,
        source,
        worktree,
        checks,
        red,
        preexisting,
        opts.slug,
      );
    }
    dropHostVerdictsExcept(runtime, fingerprint);
    const evidence = formatIncidentEvidence(
      runtime,
      source,
      worktree,
      red,
      opts,
    );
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
          );
        };
        return opts.lock ? integrationExclusive(runtime, turn) : turn();
      },
    );
    return settleInfraOutcome(
      outcome,
      runtime,
      iteration,
      source,
      worktree,
      checks,
      red,
      preexisting,
      opts.slug,
    );
  }
  const evidence = formatIncidentEvidence(runtime, source, worktree, red, opts);
  const outcome = await runInfraTurnOutcome(
    runtime,
    iteration,
    evidence,
    opts.lock,
    undefined,
  );
  return settleInfraOutcome(
    outcome,
    runtime,
    iteration,
    source,
    worktree,
    checks,
    red,
    preexisting,
    opts.slug,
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
