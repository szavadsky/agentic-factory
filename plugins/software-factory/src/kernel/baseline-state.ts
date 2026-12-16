/** The base-gate state every task verdict and prompt reads. */

import type { BaseGateState, RepoBaseGateState } from "./baseline-types.js";
import {
  formatFailingChecks,
  gateFailureIdentities,
  gateSignatureKey,
  isAdvisoryCheck,
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
  UNIDENTIFIED_GATE_FAILURE,
} from "./gates.js";
import type { CheckResult } from "../core/checks/types.js";
import type { StepRecord } from "./types.js";
import { recordDirName } from "./store/folder-records.js";

export const BASELINE_INFRA_STEP = "baseline-infra";

/**
 * Pre-flight records one base run per commit. Everything that judges a task's
 * gates reads this: a failure already red on the base is not the task's. The
 * per-repo latest record decides: an infra latest keeps that repo's last
 * trusted `baseline` set instead of emptying it, no trusted record for a repo
 * omits it, and none trusted anywhere returns undefined (baseline unknown).
 */
export function recordedBaseGates(
  records: readonly StepRecord[],
): BaseGateState | undefined {
  const byRepo = new Map<string, StepRecord[]>();
  for (const record of [...records]
    .filter(
      (r) =>
        (r.step === "baseline" || r.step === BASELINE_INFRA_STEP) &&
        r.actor === "script" &&
        r.endedAt &&
        r.base,
    )
    .sort((a, b) => a.seq - b.seq)) {
    const repo = record.repo ?? "";
    const group = byRepo.get(repo);
    if (group) group.push(record);
    else byRepo.set(repo, [record]);
  }
  const picked: StepRecord[] = [];
  for (const group of byRepo.values()) {
    const latest = group[group.length - 1]!;
    const pick =
      latest.step === "baseline"
        ? latest
        : [...group].reverse().find((r) => r.step === "baseline");
    if (!pick || !pick.base || !pick.checks) continue;
    picked.push(pick);
  }
  if (picked.length === 0) return undefined;
  const repos = picked.map(
    (r): RepoBaseGateState => ({
      repo: r.repo ?? "",
      record: recordDirName(r.seq, r),
      commit: r.base!,
      ok: r.ok !== false,
      checks: r.checks!,
    }),
  );
  const [primary] = repos;
  const combined: BaseGateState = {
    commit: primary!.commit,
    record: primary!.record,
    ok: repos.every((repo) => repo.ok),
    checks: repos.flatMap((repo) => repo.checks),
  };
  return repos.length > 1 || repos.some((repo) => repo.repo !== "")
    ? { ...combined, repos }
    : combined;
}

/**
 * The latest pre-flight base record for a repo, if any. The latest record
 * decides trusted vs infra: a `baseline` latest is trusted, a
 * `baseline-infra` latest supersedes earlier trusted records for that repo.
 */
export function latestBaseRecord(
  records: readonly StepRecord[],
  repo?: string,
): StepRecord | undefined {
  return [...records]
    .filter(
      (r) =>
        (r.step === "baseline" || r.step === BASELINE_INFRA_STEP) &&
        r.actor === "script" &&
        r.endedAt &&
        r.base &&
        (r.repo ?? "") === (repo ?? ""),
    )
    .sort((a, b) => b.seq - a.seq)[0];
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

function bypassSource(
  check: CheckResult,
  baseSet: ReadonlySet<string>,
  cutSet: ReadonlySet<string>,
): "base" | "cut" | undefined {
  if (
    check.ok ||
    isInfraCheck(check) ||
    isCleanupUnresolved(check) ||
    isAdvisoryCheck(check) ||
    isIncompleteGateEvidence(check)
  )
    return undefined;
  const identities = gateFailureIdentities(check);
  const keys =
    identities.size === 0
      ? [gateSignatureKey(check.name, UNIDENTIFIED_GATE_FAILURE)]
      : [...identities];
  let source: "base" | "cut" | undefined;
  for (const key of keys) {
    if (baseSet.has(key)) return "base";
    if (cutSet.has(key)) source = "cut";
  }
  return source;
}

export function baselineVerdictNote(
  base: BaseGateState | undefined,
  checks: readonly CheckResult[] | undefined,
  charged: readonly CheckResult[],
  baseSet: ReadonlySet<string>,
  cutSet: ReadonlySet<string>,
): string {
  if (charged.length === 0) return "";
  let bypassedByBase = false;
  let bypassedByCut = false;
  for (const check of checks ?? []) {
    const source = bypassSource(check, baseSet, cutSet);
    if (source === "base") bypassedByBase = true;
    if (source === "cut") bypassedByCut = true;
  }
  if (!base) {
    return bypassedByCut
      ? "inherited red bypassed against the cut baseline"
      : "baseline unknown: no trusted baseline recorded; this red is charged to the task";
  }
  if (bypassedByBase)
    return `inherited red bypassed against trusted baseline ${base.commit.slice(0, 10)}`;
  return bypassedByCut ? "inherited red bypassed against the cut baseline" : "";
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
      isCleanupUnresolved(check) ||
      isAdvisoryCheck(check) ||
      isStaleGateCheck(check) ||
      isIncompleteGateEvidence(check)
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
