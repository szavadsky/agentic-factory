import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../core/checks/types.js";
import type { HostPlatform } from "../core/os/types.js";
import { openCicdRepair } from "./cicd-repair.js";
import type {
  CicdRepairEvidence,
  CicdRepairFailure,
} from "./cicd-repair-types.js";
import { namedTestFiles, worktreeTestFiles } from "./dev-cicd-test-files.js";
import { devCicdGateCatalog, testsGateFrom } from "./dev-cicd-gates.js";
import {
  DEV_PIPELINE_STEP,
  type ConcernRecovery,
  type DevPipelineBodyResult,
  type DevPipelineError,
} from "./dev-cicd-types.js";
import {
  gateCleanupCause,
  isAdvisoryCheck,
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  UNIDENTIFIED_GATE_FAILURE,
} from "./gate-predicates.js";
import {
  consoleOutputIdentity,
  ledgerEntryKey,
} from "./gate-identity-ledger-identities.js";
import {
  commitGateLedgerRoutes,
  devCicdConcernFingerprint,
  devCicdFileFingerprint,
  filterNewOrRegressedIdentities,
  type GateFailureIdentity,
  ledgerCheckIdentities,
  recordGateFlips,
  resolveGateLedgerIdentities,
} from "./gate-identity-ledger.js";
import { judgeTree, judgedChecks } from "./gate-tree.js";
import { resolveGates } from "./infra.js";
import { REPAIR_LEASE_PRIORITY } from "./next.js";
import { scriptMeta } from "./record.js";
import { fastGates } from "./slow-fast.js";
import { recordDirName } from "./store.js";
import { GATE_WALL_MS_DETAIL } from "./gate-timing.js";
import type {
  DevPipelineOutcome,
  GateConfig,
  KernelRuntime,
  OpenDevCicdConcern,
} from "./types.js";
import type { CicdConcernKind } from "./types/outcome.js";

export const LEDGER_DEDUPED_RECOVERY: ConcernRecovery = {
  outcome: "ok",
  summary:
    "known failure identity already owned in gate ledger; skipping duplicate routing",
};

export function targetFileIdentity(
  gate: string,
  kind: CicdConcernKind,
  worktreePath: string,
  repo?: string,
): GateFailureIdentity {
  return {
    gate,
    ...(repo ? { repo } : {}),
    fingerprint: devCicdFileFingerprint(gate, kind, worktreePath),
    unstructured: false,
    label: worktreePath,
  };
}

export function concernFallbackIdentity(
  gate: string,
  concern: Pick<OpenDevCicdConcern, "kind" | "summary" | "evidence">,
  repo?: string,
): GateFailureIdentity {
  return {
    gate,
    ...(repo ? { repo } : {}),
    fingerprint: devCicdConcernFingerprint(gate, concern),
    unstructured: true,
    label: concern.summary,
  };
}

export async function consultSingleIdentity(
  runtime: KernelRuntime,
  identity: GateFailureIdentity,
  iteration?: number,
): Promise<boolean> {
  const { newOrRegressed } = await filterNewOrRegressedIdentities(
    runtime.store,
    [identity],
    {
      iteration,
      flows: runtime.configs.process.flows,
      gateCatalog: devCicdGateCatalog(runtime),
    },
  );
  return newOrRegressed.length > 0;
}

export async function consultIdentities(
  runtime: KernelRuntime,
  identities: readonly GateFailureIdentity[],
  iteration?: number,
): Promise<GateFailureIdentity[]> {
  const { newOrRegressed } = await filterNewOrRegressedIdentities(
    runtime.store,
    identities,
    {
      iteration,
      flows: runtime.configs.process.flows,
      gateCatalog: devCicdGateCatalog(runtime),
    },
  );
  return newOrRegressed;
}

export async function consultCheckReds(
  runtime: KernelRuntime,
  redChecks: readonly CheckResult[],
  iteration?: number,
): Promise<GateFailureIdentity[]> {
  const complete = redChecks.filter(
    (check) => !isIncompleteGateEvidence(check),
  );
  const incomplete = redChecks.filter(isIncompleteGateEvidence);
  const fresh: GateFailureIdentity[] = [];
  for (const check of complete) {
    const identities = ledgerCheckIdentities(check);
    const output = consoleOutputIdentity(identities);
    if (output && !(await consultSingleIdentity(runtime, output, iteration))) {
      continue;
    }
    fresh.push(...(await consultIdentities(runtime, identities, iteration)));
  }
  // Incomplete evidence cannot be proven known: route it fresh under the gate
  // instead of matching a partial identity the ledger may not carry.
  const unproven: GateFailureIdentity[] = incomplete.map((check) => ({
    gate: check.name,
    ...(check.repo ? { repo: check.repo } : {}),
    fingerprint: UNIDENTIFIED_GATE_FAILURE,
    unstructured: true,
    label: UNIDENTIFIED_GATE_FAILURE,
  }));
  return [...fresh, ...unproven];
}

export function customPipelineCandidates(
  gateName: string,
  concern: OpenDevCicdConcern,
  worktree: string,
  repo: string | undefined = concern.repo,
): GateFailureIdentity[] {
  const named = worktreeTestFiles(
    [concern.summary, concern.evidence ?? ""],
    worktree,
  );
  if (named.length > 0) {
    return named.map((file) =>
      targetFileIdentity(gateName, concern.kind, file, repo),
    );
  }
  return [concernFallbackIdentity(gateName, concern, repo)];
}

export function customPipelineBody(
  parsed: { outcome: DevPipelineOutcome; summary: string; files?: string[] },
  concern: OpenDevCicdConcern,
  gateName: string,
  worktree: string,
  candidateIdentities: readonly GateFailureIdentity[],
  newOrRegressed: readonly GateFailureIdentity[],
  repo: string | undefined = concern.repo,
): DevPipelineBodyResult {
  const result: DevPipelineBodyResult = {
    outcome: parsed.outcome,
    summary: parsed.summary,
    routedIdentities: [],
    resolvedIdentities: [],
    // Custom pipelines assert outcomes after arbitrary worktree changes; the
    // kernel observed no re-run, so their resolutions never count as flips.
    flippedIdentities: [],
  };
  if (parsed.outcome === "temporary workaround") {
    const files = worktreeTestFiles([parsed.summary], worktree, parsed.files);
    if (files.length > 0) {
      result.skipTests = files;
      result.routedIdentities = files.map((file) =>
        targetFileIdentity(gateName, concern.kind, file, repo),
      );
    }
  } else if (parsed.outcome === "cannot close") {
    result.routedIdentities = [...newOrRegressed];
  } else {
    result.resolvedIdentities = [...candidateIdentities];
  }
  return result;
}

function pipelineRepairFailures(
  identities: readonly GateFailureIdentity[],
  tests?: readonly string[],
): CicdRepairFailure[] {
  return identities.map((identity) => {
    const label =
      typeof identity.label === "string" ? identity.label : undefined;
    return {
      gate: identity.gate,
      ...(identity.repo ? { repo: identity.repo } : {}),
      ...(label !== undefined &&
      (tests?.includes(label) || /\.test\.[cm]?[jt]sx?$/.test(label))
        ? { test: label }
        : {}),
      fingerprint: identity.fingerprint,
    };
  });
}

function pipelineRepairEvidence(
  runtime: KernelRuntime,
  iteration: number,
  seq: number,
  concern: OpenDevCicdConcern,
  summary: string,
  opts: { recordDir?: string; outcomePath?: string } = {},
): CicdRepairEvidence {
  const recordsDir = runtime.store.recordsDir;
  const recordDir = opts.recordDir
    ? opts.recordDir
    : typeof recordsDir === "string" && recordsDir.length > 0
      ? path.join(
          recordsDir,
          recordDirName(
            seq,
            scriptMeta(iteration, DEV_PIPELINE_STEP, { slug: concern.slug }),
          ),
        )
      : undefined;
  const logPath = opts.outcomePath
    ? `${opts.outcomePath}.log`
    : recordDir
      ? path.join(recordDir, "outcome", "dev-pipeline.yaml.log")
      : undefined;
  return {
    ...(concern.evidence !== undefined ? { concern: concern.evidence } : {}),
    pipeline: summary,
    ...(recordDir !== undefined ? { pipelineRecord: recordDir } : {}),
    ...(logPath !== undefined && fs.existsSync(logPath)
      ? { pipelineLog: logPath }
      : {}),
  };
}

export async function settleDevPipelineLedger(
  runtime: KernelRuntime,
  iteration: number,
  seq: number,
  concern: OpenDevCicdConcern,
  body: DevPipelineBodyResult,
  opts: { recordDir?: string; outcomePath?: string } = {},
): Promise<string> {
  const { quarantined } =
    body.flippedIdentities.length > 0
      ? await recordGateFlips(runtime.store, body.flippedIdentities, {
          meta: { iteration, slug: concern.slug },
          gateCatalog: devCicdGateCatalog(runtime),
        })
      : { quarantined: [] };
  if (body.resolvedIdentities.length > 0) {
    const quarantinedKeys = new Set(
      quarantined.map((id) => ledgerEntryKey(id.gate, id.fingerprint, id.repo)),
    );
    const toResolve = body.resolvedIdentities.filter(
      (id) =>
        !quarantinedKeys.has(ledgerEntryKey(id.gate, id.fingerprint, id.repo)),
    );
    if (toResolve.length > 0) {
      await resolveGateLedgerIdentities(runtime.store, toResolve, { seq });
    }
    if (quarantined.length > 0) {
      body.summary +=
        quarantined.length === 1
          ? "; quarantined 1 flaky identity as debt"
          : `; quarantined ${quarantined.length} flaky identities as debt`;
    }
  }
  const evidence = pipelineRepairEvidence(
    runtime,
    iteration,
    seq,
    concern,
    body.summary,
    opts,
  );
  if (body.skipTests && body.skipTests.length > 0) {
    const repair = await openCicdRepair(runtime, {
      concernSeq: concern.concernSeq,
      ...(concern.repo ? { repo: concern.repo } : {}),
      kind: concern.kind,
      cause: concern.summary,
      tests: body.skipTests,
      skipTests: body.skipTests,
      evidence,
      failures: pipelineRepairFailures(body.routedIdentities, body.skipTests),
    });
    if (body.routedIdentities.length > 0) {
      await commitGateLedgerRoutes(
        runtime.store,
        [
          {
            identities: body.routedIdentities,
            owner: { kind: "task", id: repair },
          },
        ],
        { seq, iteration },
      );
    }
    return `${body.summary}; repair task ${repair}`;
  }
  if (body.outcome === "cannot close") {
    const repair = await openCicdRepair(runtime, {
      concernSeq: concern.concernSeq,
      ...(concern.repo ? { repo: concern.repo } : {}),
      kind: concern.kind,
      cause: concern.summary,
      evidence,
      failures: pipelineRepairFailures(body.routedIdentities),
    });
    if (body.routedIdentities.length > 0) {
      await commitGateLedgerRoutes(
        runtime.store,
        [
          {
            identities: body.routedIdentities,
            owner: { kind: "task", id: repair },
          },
        ],
        { seq, iteration },
      );
    }
    return `${body.summary}; repair task ${repair}`;
  }
  return body.summary;
}

function checkInfraCause(check: CheckResult): string | undefined {
  const cleanup = gateCleanupCause(check);
  if (cleanup) return cleanup;
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const raw = (details as Record<string, unknown>).cause;
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function checkWallMs(check: CheckResult | undefined): number | undefined {
  const details = check?.details;
  if (typeof details !== "object" || details === null) return undefined;
  const raw = (details as Record<string, unknown>)[GATE_WALL_MS_DETAIL];
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? raw
    : undefined;
}

/** The declared tests gate in the fast tier; a slow-tier gate never runs here. */
export function fastTestsGate(runtime: KernelRuntime): GateConfig | undefined {
  return testsGateFrom(
    fastGates(resolveGates(runtime.store.goalDir, runtime.configs.repo.gates)),
  );
}

/** The declared tests gate in any tier. */
export function declaredTestsGate(
  runtime: KernelRuntime,
): GateConfig | undefined {
  return testsGateFrom(
    resolveGates(runtime.store.goalDir, runtime.configs.repo.gates),
  );
}

export function noFastTestsGate(kind: CicdConcernKind): DevPipelineError {
  return {
    error: `repo declares no fast tests gate to re-run the ${kind} CI/CD concern; its tests gate is slow-tier`,
    couldNotStart: true,
  };
}

/** The repo's declared tests gate, unscoped, for a worktree without the runner. */
export async function runDeclaredTestsGate(
  runtime: KernelRuntime,
  concern: OpenDevCicdConcern,
  worktree: string,
  boundMs: number,
  gateName: string,
  opts: { iteration?: number; platform?: HostPlatform } = {},
): Promise<ConcernRecovery | DevPipelineError> {
  const gate = fastTestsGate(runtime);
  if (!gate) {
    return declaredTestsGate(runtime)
      ? noFastTestsGate(concern.kind)
      : {
          error: `repo declares no tests gate to re-run the ${concern.kind} CI/CD concern; add a gate with id "tests" or a JUnit report`,
          couldNotStart: true,
        };
  }
  const named = namedTestFiles(concern, worktree);
  const preIdentities: GateFailureIdentity[] =
    named.length > 0
      ? named.map((file) =>
          targetFileIdentity(gateName, concern.kind, file, concern.repo),
        )
      : [concernFallbackIdentity(gateName, concern, concern.repo)];
  const newPre = await consultIdentities(
    runtime,
    preIdentities,
    opts.iteration,
  );
  if (newPre.length === 0) return LEDGER_DEDUPED_RECOVERY;
  const startedAt = performance.now();
  const checks = judgedChecks(
    await judgeTree({
      env: runtime,
      cwd: worktree,
      only: new Set([gate.id]),
      platform: opts.platform,
      leasePriority: REPAIR_LEASE_PRIORITY,
      reuse: "none",
    }),
  );
  const elapsedMs = performance.now() - startedAt;
  const infra = checks.find(
    (check) => isInfraCheck(check) || isCleanupUnresolved(check),
  );
  if (infra) {
    const cause = checkInfraCause(infra);
    return {
      error: `tests gate "${gate.id}" could not run: ${infra.summary}${
        cause && !infra.summary.includes(cause) ? `; ${cause}` : ""
      }`,
      couldNotStart: true,
    };
  }
  const red = checks.filter((check) => !check.ok);
  if (red.length === 0) {
    const wallMs = checkWallMs(checks[0]) ?? elapsedMs;
    if (concern.kind === "too-slow" && wallMs > boundMs) {
      return {
        outcome: "cannot close",
        summary: `re-ran the declared tests gate "${gate.id}" in the raising worktree: wall ${Math.round(wallMs)}ms exceeded suite bound ${boundMs}ms`,
        routedIdentities: newPre,
      };
    }
    return {
      outcome: "ok",
      summary: `re-ran the declared tests gate "${gate.id}" in the raising worktree: green`,
      resolvedIdentities: preIdentities,
      ...(concern.kind !== "too-slow"
        ? { flippedIdentities: preIdentities }
        : {}),
    };
  }
  const newReds = await consultCheckReds(runtime, red, opts.iteration);
  if (newReds.length === 0) return LEDGER_DEDUPED_RECOVERY;
  return {
    outcome: "cannot close",
    summary: `re-ran the declared tests gate "${gate.id}" in the raising worktree: still red (${red
      .map((check) =>
        isAdvisoryCheck(check) ? `${check.name}, advisory` : check.name,
      )
      .join("; ")})`,
    routedIdentities: [...newReds, newPre[0]!],
  };
}
