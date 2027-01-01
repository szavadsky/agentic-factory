/** The base-gate state every task verdict and prompt reads. */

import type {
  BaseGateState,
  RepoBaseGateState,
  UnrunGate,
} from "./baseline-types.js";
import {
  formatFailingChecks,
  gateFailureIdentities,
  gateSignatureKey,
  gateSignatures,
} from "./gates.js";
import {
  isAdvisoryCheck,
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
  UNIDENTIFIED_GATE_FAILURE,
  findingDetails,
} from "./gate-predicates.js";
import {
  hasLedgerPreexistingKey,
  hasPreexistingKey,
  ledgerCheckIdentities,
  ledgerPreexistingKey,
  repoScopedKey,
} from "./gate-identity-ledger-identities.js";
import type { CheckResult } from "../core/checks/types.js";
import type { GateConfig, StepRecord } from "./types.js";
import { TESTER_STEP } from "./tester-types.js";
import { recordDirName } from "./store/record-identity.js";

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
 * The earliest pre-flight record that set the goal start: the commit the goal
 * started from. Later launches record their own heads, so only the earliest
 * run is the goal start.
 */
export function recordedGoalStartRecord(
  records: readonly StepRecord[],
): StepRecord | undefined {
  return records
    .filter(
      (r) =>
        (r.step === "baseline" || r.step === BASELINE_INFRA_STEP) &&
        r.actor === "script" &&
        r.endedAt &&
        r.base,
    )
    .sort((a, b) => a.seq - b.seq)[0];
}

export function recordedGoalStart(
  records: readonly StepRecord[],
): string | undefined {
  return recordedGoalStartRecord(records)?.base;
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

/** A tester verdict on one gate; undefined when the check settles nothing. */
function testerVerdict(check: CheckResult): UnrunGate["tester"] {
  if (check.skipped || isInfraCheck(check) || isCleanupUnresolved(check))
    return undefined;
  // Output-line signatures are console text, not failing cases.
  const failing = check.ok
    ? []
    : [...gateSignatures(check)]
        .filter((signature) => !signature.startsWith("line: "))
        .map((signature) => signature.slice(`${check.name} > `.length));
  return { ok: check.ok, failing };
}

/**
 * `base` naming the configured gates its record did not run (in any one repo),
 * each with the tester's last verdict. A base that ran every gate is returned
 * as is.
 */
export function withUnrunGates(
  base: BaseGateState | undefined,
  records: readonly StepRecord[],
  gates: readonly Pick<GateConfig, "id">[],
): BaseGateState | undefined {
  if (!base) return undefined;
  const repos = base.repos ?? [base];
  const missed = gates.filter(
    (gate) =>
      !repos.every((repo) =>
        repo.checks.some((check) => check.name === gate.id && !check.skipped),
      ),
  );
  if (missed.length === 0) return base;
  const runs = records
    .filter(
      (r) =>
        r.step === TESTER_STEP &&
        r.actor === "script" &&
        r.endedAt &&
        !r.skipped,
    )
    .sort((a, b) => b.seq - a.seq);
  const unrun = missed.map(({ id }): UnrunGate => {
    for (const run of runs) {
      const check = run.checks?.find((c) => c.name === id);
      const verdict = check && testerVerdict(check);
      if (verdict)
        return { name: id, tester: { commit: run.commit, ...verdict } };
    }
    return { name: id };
  });
  return { ...base, unrun };
}

/** Failing cases one unrun gate lists before counting the rest. */
const UNRUN_CASES_SHOWN = 20;

/** One `- gate: verdict` line per gate the base did not run. */
export function unrunGateLines(unrun: readonly UnrunGate[]): string[] {
  return unrun.map(({ name, tester }) => {
    if (!tester) return `- ${name}: no tester verdict`;
    const commit = tester.commit?.slice(0, 10) ?? "an unrecorded commit";
    const verdict = `- ${name}: tester ${tester.ok ? "green" : "red"} at ${commit}`;
    const { failing } = tester;
    if (failing.length === 0) return verdict;
    const more =
      failing.length > UNRUN_CASES_SHOWN
        ? `; +${failing.length - UNRUN_CASES_SHOWN} more`
        : "";
    return `${verdict}: ${failing.slice(0, UNRUN_CASES_SHOWN).join("; ")}${more}`;
  });
}

/** Opens the unrun block; the base-gate prompt wording keys on it. */
const UNRUN_GATES_HEADING = "gates the base did not run:";

export function formatBaseGates(base: BaseGateState | undefined): string {
  if (!base) return BASE_GATES_NOT_RECORDED;
  const status =
    base.repos && base.repos.length > 1
      ? base.repos
          .map((repo) => `${repo.repo || "manifest"}: ${formatRepoBase(repo)}`)
          .join("\n")
      : formatRepoBase(base);
  if (!base.unrun) return status;
  // The status goes last: the prompt appends its wording to the final line.
  return [
    UNRUN_GATES_HEADING,
    ...unrunGateLines(base.unrun).map((line) => `  ${line}`),
    `  ${status}`,
  ].join("\n");
}

/** The failure identities one check is matched on against base and cut sets. */
function identityKeys(check: CheckResult): string[] {
  const identities = gateFailureIdentities(check);
  return identities.size === 0
    ? [gateSignatureKey(check.name, UNIDENTIFIED_GATE_FAILURE)]
    : [...identities];
}

/** Whether a check can count as inherited red: the verdict exclusions. */
function isInheritedCandidate(check: CheckResult): boolean {
  return !(
    check.ok ||
    isInfraCheck(check) ||
    isCleanupUnresolved(check) ||
    isAdvisoryCheck(check) ||
    isIncompleteGateEvidence(check)
  );
}

/** Labels for the new (charged) identities of one mixed gate. */
function chargedLabels(
  check: CheckResult,
  fresh: ReadonlySet<string>,
): string[] {
  const fromFindings = (findingDetails(check) ?? [])
    .filter(
      (finding) =>
        finding.tool !== "log" &&
        finding.severity === "error" &&
        fresh.has(finding.fingerprint),
    )
    .map((finding) =>
      [finding.file, finding.rule ?? finding.message]
        .filter(Boolean)
        .join(" > "),
    );
  if (fromFindings.length > 0) return [...new Set(fromFindings)];
  const fromSignatures = [...gateSignatures(check)].filter((signature) =>
    fresh.has(gateSignatureKey(check.name, signature)),
  );
  if (fromSignatures.length > 0) return fromSignatures;
  return [...fresh].map((key) => key.slice(check.name.length + 1) || key);
}

/** Charged-failure labels shown in one mixed gate's note before capping. */
const MIXED_LABELS_SHOWN = 5;

/** One check's inherited/new identity split against base and cut sets. */
interface GateInheritance {
  inBase: boolean;
  inCut: boolean;
  fresh: string[];
  /** Labels of identities fresh on the ledger-normalised matching. */
  ledgerFresh: string[];
  /** Whether any ledger identity matched base or cut. */
  ledgerOverlap: boolean;
}

/** The split, or undefined when the check cannot count as inherited red. */
function inheritanceOf(
  check: CheckResult,
  baseSet: ReadonlySet<string>,
  cutSet: ReadonlySet<string>,
): GateInheritance | undefined {
  if (!isInheritedCandidate(check)) return undefined;
  const repo = check.repo;
  const keys = identityKeys(check);
  const ledgerIdentities = ledgerCheckIdentities(check);
  const hasRaw = (set: ReadonlySet<string>, key: string) =>
    hasPreexistingKey(set, key, repo);
  const hasLedger = (
    set: ReadonlySet<string>,
    identity: (typeof ledgerIdentities)[number],
  ) =>
    hasLedgerPreexistingKey(
      set,
      identity.gate,
      identity.fingerprint,
      identity.repo ?? repo,
    );
  const rawInBase = keys.some((key) => hasRaw(baseSet, key));
  const rawInCut = keys.some((key) => hasRaw(cutSet, key));
  const ledgerInBase = ledgerIdentities.some((identity) =>
    hasLedger(baseSet, identity),
  );
  const ledgerInCut = ledgerIdentities.some((identity) =>
    hasLedger(cutSet, identity),
  );
  const inBase = rawInBase || ledgerInBase;
  const inCut = rawInCut || ledgerInCut;
  if (!inBase && !inCut) return undefined;
  return {
    inBase,
    inCut,
    fresh: keys.filter((key) => !hasRaw(baseSet, key) && !hasRaw(cutSet, key)),
    ledgerFresh: ledgerIdentities
      .filter(
        (identity) =>
          !hasLedger(baseSet, identity) && !hasLedger(cutSet, identity),
      )
      .map((identity) => identity.label ?? identity.fingerprint),
    ledgerOverlap: ledgerInBase || ledgerInCut,
  };
}

/** The note sentence for one mixed gate, naming its charged difference. */
function mixedSentence(
  check: CheckResult,
  inheritance: GateInheritance,
  base: BaseGateState | undefined,
): string {
  const labels =
    inheritance.ledgerOverlap && inheritance.ledgerFresh.length > 0
      ? [...new Set(inheritance.ledgerFresh)]
      : chargedLabels(check, new Set(inheritance.fresh));
  const shown = labels.slice(0, MIXED_LABELS_SHOWN).join(", ");
  const more =
    labels.length > MIXED_LABELS_SHOWN
      ? `, +${labels.length - MIXED_LABELS_SHOWN} more`
      : "";
  const source =
    inheritance.inBase && base
      ? `trusted baseline ${base.commit.slice(0, 10)}`
      : inheritance.inBase
        ? "the base baseline"
        : "the cut baseline";
  return `gate "${check.name}" mixes inherited red (${source}) with new failures charged to the task: ${shown}${more}`;
}

/** The whole-gate bypass wording for wholly inherited reds. */
function bypassSentence(
  base: BaseGateState | undefined,
  bypassedByBase: boolean,
  bypassedByCut: boolean,
  mixedShown: boolean,
): string {
  if (bypassedByBase && base)
    return `inherited red bypassed against trusted baseline ${base.commit.slice(0, 10)}`;
  if (bypassedByCut) return "inherited red bypassed against the cut baseline";
  if (!mixedShown && !base)
    return "baseline unknown: no trusted baseline recorded; this red is charged to the task";
  return "";
}

export function baselineVerdictNote(
  base: BaseGateState | undefined,
  checks: readonly CheckResult[] | undefined,
  charged: readonly CheckResult[],
  baseSet: ReadonlySet<string>,
  cutSet: ReadonlySet<string>,
): string {
  if (charged.length === 0) return "";
  const chargedSet = new Set(charged);
  let bypassedByBase = false;
  let bypassedByCut = false;
  const mixed: string[] = [];
  for (const check of checks ?? []) {
    const inheritance = inheritanceOf(check, baseSet, cutSet);
    if (!inheritance) continue;
    const isMixed = inheritance.ledgerOverlap
      ? inheritance.ledgerFresh.length > 0
      : inheritance.fresh.length > 0;
    if (chargedSet.has(check) && isMixed) {
      // Mixed gate: part inherited, part the task's. Name the charged
      // difference; the gate is not bypassed as a whole.
      mixed.push(mixedSentence(check, inheritance, base));
    } else if (inheritance.inBase) {
      bypassedByBase = true;
    } else {
      bypassedByCut = true;
    }
  }
  const bypass = bypassSentence(
    base,
    bypassedByBase,
    bypassedByCut,
    mixed.length > 0,
  );
  return [...mixed, bypass].filter(Boolean).join("; ");
}

function addPreexistingCheckKeys(
  inherited: Set<string>,
  check: CheckResult,
  stateRepo: string,
): void {
  if (
    check.ok ||
    isInfraCheck(check) ||
    isCleanupUnresolved(check) ||
    isAdvisoryCheck(check) ||
    isStaleGateCheck(check) ||
    isIncompleteGateEvidence(check)
  )
    return;
  const repo = stateRepo || check.repo;
  const identities = gateFailureIdentities(check);
  if (identities.size === 0) {
    inherited.add(
      repoScopedKey(
        gateSignatureKey(check.name, UNIDENTIFIED_GATE_FAILURE),
        repo,
      ),
    );
  } else {
    for (const identity of identities)
      inherited.add(repoScopedKey(identity, repo));
  }
  for (const identity of ledgerCheckIdentities(check, { repo })) {
    inherited.add(
      ledgerPreexistingKey(
        identity.gate,
        identity.fingerprint,
        identity.repo ?? repo,
      ),
    );
  }
}

/**
 * Inherited red, one key per failing identity. The identity is the finding
 * model's fingerprint when the base check named report failures, else the
 * output-line signature. Ledger-normalised keys are carried beside the raw
 * identities, so a failure whose timestamp or duration drifted matches on
 * the ledger identity the verdict's second stage matches on. A gate that was
 * red on baseline suppresses only the failures it already showed; a silent
 * red gate offers only its name. Infra checks were never a red verdict and
 * contribute nothing, and stale checks (recorded before run roots were
 * stored) contribute nothing: their basename-collapsed paths must never
 * match a current run's below-root tail.
 */
export function preexistingRed(base: BaseGateState | undefined): Set<string> {
  const inherited = new Set<string>();
  const states =
    base?.repos && base.repos.length > 0
      ? base.repos
      : [{ repo: "", checks: base?.checks ?? [] }];
  for (const state of states) {
    for (const check of state.checks) {
      addPreexistingCheckKeys(inherited, check, state.repo);
    }
  }
  return inherited;
}
