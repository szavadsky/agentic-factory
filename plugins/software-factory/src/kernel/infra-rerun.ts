/** The one re-run of red gates on an unchanged tree, recording what flips green. */

import type { CheckResult } from "../core/checks/types.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import {
  ledgerCheckIdentities,
  recordGateFlips,
} from "./gate-identity-ledger.js";
import type { GateFailureIdentity } from "./gate-identity-ledger-types.js";
import { gateFlakeTests } from "./gates.js";
import { judgeTree, judgedChecks } from "./gate-tree.js";
import { appendGateFlake } from "./record.js";
import type { KernelRuntime } from "./types.js";
import {
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
} from "./gate-predicates.js";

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
 * when any flips green. A target keeps its original red if the re-run hits
 * infra.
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
    leasePriority?: number;
  } = {},
): Promise<CheckResult[]> {
  if (targets.size === 0) return checks;
  const rerun = judgedChecks(
    await judgeTree({
      env: runtime,
      cwd,
      tree,
      only: targets,
      leasePriority: opts.leasePriority,
      reuse: "none",
    }),
  );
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
    await recordGateFlips(runtime.store, flakeFlipIdentities(flipped), {
      ...(opts.meta ? { meta: opts.meta } : {}),
      gateCatalog: devCicdGateCatalog(runtime),
    });
  }
  return checks.map((check) => {
    const next = fresh.get(check.name);
    if (!next || (!next.ok && isInfraCheck(next))) return check;
    return next;
  });
}
