/** The base-gate state every task verdict and prompt reads. */

import type { BaseGateState, RepoBaseGateState } from "./baseline-types.js";
import {
  formatFailingChecks,
  gateFailureIdentities,
  gateSignatureKey,
  isAdvisoryCheck,
  isInfraCheck,
  isStaleGateCheck,
  UNIDENTIFIED_GATE_FAILURE,
} from "./gates.js";
import type { StepRecord } from "./types.js";

export const BASELINE_INFRA_STEP = "baseline-infra";

/**
 * Pre-flight records one base run per commit. Everything that judges a task's
 * gates reads this: a failure already red on the base is not the task's. An
 * infra run marks the baseline untrustworthy (`baseline-infra`) so an older
 * red record cannot be inherited into tasks that start from a newer head.
 */
export function recordedBaseGates(
  records: readonly StepRecord[],
): BaseGateState | undefined {
  const latestByRepo = new Map<string, StepRecord>();
  for (const record of [...records]
    .filter(
      (r) =>
        (r.step === "baseline" || r.step === BASELINE_INFRA_STEP) &&
        r.actor === "script" &&
        r.endedAt &&
        r.base,
    )
    .sort((a, b) => a.seq - b.seq))
    latestByRepo.set(record.repo ?? "", record);
  const latest = [...latestByRepo.values()];
  if (
    latest.length === 0 ||
    latest.some((r) => r.step !== "baseline" || !r.base || !r.checks)
  )
    return undefined;
  const repos = latest.map(
    (r): RepoBaseGateState => ({
      repo: r.repo ?? "",
      commit: r.base!,
      ok: r.ok !== false,
      checks: r.checks!,
    }),
  );
  const [primary] = repos;
  const combined: BaseGateState = {
    commit: primary!.commit,
    ok: repos.every((repo) => repo.ok),
    checks: repos.flatMap((repo) => repo.checks),
  };
  return repos.length > 1 || repos.some((repo) => repo.repo !== "")
    ? { ...combined, repos }
    : combined;
}

/**
 * The base the earliest pre-flight run recorded, the commit the goal started from.
 * Later launches record their own heads, so only the earliest run is the goal start.
 */
export function recordedGoalStart(
  records: readonly StepRecord[],
): string | undefined {
  return records
    .filter(
      (r) =>
        (r.step === "baseline" || r.step === BASELINE_INFRA_STEP) &&
        r.actor === "script" &&
        r.endedAt &&
        r.base,
    )
    .sort((a, b) => a.seq - b.seq)[0]?.base;
}

/** What a prompt says when pre-flight recorded no trustworthy base run. */
export const BASE_GATES_NOT_RECORDED = "not recorded";

/**
 * The base tree's recorded gate result for a prompt: the commit and colour,
 * with the failing checks when red. `not recorded` is distinct from green — an
 * absent record cannot support a "pre-existing" claim, so the reviewer needs
 * that state named rather than rendered as a clean base.
 */
function formatRepoBase(base: BaseGateState): string {
  const commit = base.commit.slice(0, 10);
  if (base.ok) return `base ${commit}: green`;
  const failures = formatFailingChecks(base.checks);
  return failures
    ? `base ${commit} was red before any task (pre-existing):\n${failures}`
    : `base ${commit}: red`;
}

export function formatBaseGates(base: BaseGateState | undefined): string {
  if (!base) return BASE_GATES_NOT_RECORDED;
  if (base.repos && base.repos.length > 1) {
    return base.repos
      .map((repo) => `${repo.repo || "manifest"}: ${formatRepoBase(repo)}`)
      .join("\n");
  }
  return formatRepoBase(base);
}

/**
 * Inherited red, one key per failing identity. The identity is the finding
 * model's fingerprint when the base check named report failures, else the
 * output-line signature. A gate that was red on baseline suppresses only the
 * failures it already showed; a silent red gate offers only its name. Infra
 * checks were never a red verdict and contribute nothing, and stale checks
 * (recorded before run roots were stored) contribute nothing: their
 * basename-collapsed paths must never match a current run's below-root tail.
 */
export function preexistingRed(base: BaseGateState | undefined): Set<string> {
  const inherited = new Set<string>();
  for (const check of base?.checks ?? []) {
    if (
      check.ok ||
      isInfraCheck(check) ||
      isAdvisoryCheck(check) ||
      isStaleGateCheck(check)
    )
      continue;
    const identities = gateFailureIdentities(check);
    if (identities.size === 0) {
      inherited.add(gateSignatureKey(check.name, UNIDENTIFIED_GATE_FAILURE));
      continue;
    }
    for (const identity of identities) inherited.add(identity);
  }
  return inherited;
}
