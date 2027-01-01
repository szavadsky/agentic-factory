/**
 * Gate adjudications (FlakyGateFailure): a settler, a reviewer or an
 * adjudicator may confirm a red gate on the task's tree as flaky,
 * pre-existing or unrelated. The derivation lets a task merge past reds an
 * adjudicating record covers that way. Entries the strict schema rejects
 * confirm nothing.
 */
import type { CicdRepairFailure } from "./cicd-repair-types.js";
import type { CheckResult } from "../core/checks/types.js";
import type { ReduceContext } from "./derive-types.js";
import type {
  AdjudicationFailureUnit,
  GateAdjudicationCoverage,
} from "./gate-adjudication-types.js";
import {
  checkTexts,
  failureUnits,
  isForbiddenAdjudication,
} from "./gate-adjudication-units.js";
import { isForbiddenFailureUnit } from "./gate-adjudication-forbidden.js";

import {
  UNIDENTIFIED_GATE_FAILURE,
  attributedFailures,
  isInfraCheck,
} from "./gate-predicates.js";
import {
  ledgerCheckIdentities,
  ledgerEntryKey,
} from "./gate-identity-ledger-identities.js";
import type { GateFailureIdentity } from "./gate-identity-ledger-types.js";
import { isStoppedTaskSettlerStep } from "./pending-signal.js";
import {
  type GateAdjudication,
  gateAdjudicationSchema,
  type KernelRuntime,
  type StepRecord,
  type TaskFile,
} from "./types.js";

/** One record's confirmed gate judgements; a malformed entry confirms nothing. */
export function parseGateAdjudications(rec: StepRecord): GateAdjudication[] {
  const raw = rec.outcome?.gateAdjudications;
  if (!Array.isArray(raw)) return [];
  const parsed: GateAdjudication[] = [];
  for (const entry of raw) {
    const result = gateAdjudicationSchema.safeParse(entry);
    if (result.success) parsed.push(result.data);
  }
  return parsed;
}

export function isWrongRuleDisposition(disposition: string): boolean {
  return disposition === "wrong-rule" || disposition === "rule-wrong";
}

function adjudicationMatchesCheck(
  adjudication: GateAdjudication,
  check: CheckResult,
): boolean {
  if (adjudication.gate !== check.name) return false;
  if (
    adjudication.repo !== undefined &&
    adjudication.repo !== (check.repo ?? "")
  )
    return false;
  const test = adjudication.test;
  if (test === undefined) return true;
  return checkTexts(check).some((text) => text.includes(test));
}

function adjudicationKey(adjudication: GateAdjudication): string {
  return JSON.stringify([
    adjudication.gate,
    adjudication.test ?? "",
    adjudication.repo ?? "",
    adjudication.disposition,
    adjudication.evidence,
  ]);
}

function matchUnit(
  candidates: readonly GateAdjudication[],
  unit: AdjudicationFailureUnit,
): { matched: boolean; broken: boolean; confirmed: GateAdjudication[] } {
  const matchers = candidates.filter(
    (adjudication) =>
      adjudication.test === undefined || unit.label.includes(adjudication.test),
  );
  let broken = false;
  const confirmed: GateAdjudication[] = [];
  for (const adjudication of matchers) {
    if (adjudication.disposition === "broken-by-task") {
      broken = true;
      continue;
    }
    if (
      isWrongRuleDisposition(adjudication.disposition) &&
      isForbiddenFailureUnit(unit)
    ) {
      broken = true;
      continue;
    }
    confirmed.push(adjudication);
  }
  return { matched: matchers.length > 0, broken, confirmed };
}

function adjudicateCheck(
  check: CheckResult,
  adjudications: readonly GateAdjudication[],
  seen: Set<string>,
): { covered: boolean; broken: boolean; confirmed: GateAdjudication[] } {
  const candidates = adjudications.filter(
    (adjudication) =>
      adjudication.gate === check.name &&
      (adjudication.repo === undefined ||
        adjudication.repo === (check.repo ?? "")),
  );
  let covered = true;
  let broken = false;
  const confirmed: GateAdjudication[] = [];
  for (const unit of failureUnits(check)) {
    const result = matchUnit(candidates, unit);
    if (!result.matched) covered = false;
    if (result.broken) broken = true;
    for (const adjudication of result.confirmed) {
      const key = adjudicationKey(adjudication);
      if (seen.has(key)) continue;
      seen.add(key);
      confirmed.push(adjudication);
    }
  }
  return { covered, broken, confirmed };
}

/** Coverage of charged reds by gate, repo and failing unit; confirmed excludes broken and forbidden wrong-rule entries. */
export function gateAdjudicationCoverage(
  red: readonly CheckResult[],
  adjudications: readonly GateAdjudication[],
): GateAdjudicationCoverage {
  const confirmed: GateAdjudication[] = [];
  const seen = new Set<string>();
  let covered = red.length > 0;
  let broken = false;
  for (const check of red) {
    const result = adjudicateCheck(check, adjudications, seen);
    if (!result.covered) covered = false;
    if (result.broken) broken = true;
    confirmed.push(...result.confirmed);
  }
  return { covered, broken, confirmed };
}

function isAdjudicatingRecord(
  context: ReduceContext,
  rec: StepRecord,
): boolean {
  if (isStoppedTaskSettlerStep(rec.step)) return true;
  const index = context.flowIndex.get(rec.step);
  const step = index === undefined ? undefined : context.steps[index];
  return (
    step?.review === true ||
    step?.adjudicate !== undefined ||
    /review|adjudicat/.test(rec.step)
  );
}

/**
 * The latest settler, review or adjudicator record's adjudications before
 * `rec`, looking only at records since the last boundary-step record: an
 * older judgement answers an older red set, never the current one.
 */
export function latestGateAdjudications(
  context: ReduceContext,
  rec: StepRecord,
  boundarySteps: readonly string[],
): GateAdjudication[] | undefined {
  const at = context.owned.indexOf(rec);
  if (at < 0) return undefined;
  let start = 0;
  for (let i = 0; i < at; i += 1) {
    if (boundarySteps.includes(context.owned[i]!.step)) start = i + 1;
  }
  for (let i = at - 1; i >= start; i -= 1) {
    const prior = context.owned[i]!;
    if (!isAdjudicatingRecord(context, prior)) continue;
    const adjudications = parseGateAdjudications(prior);
    if (adjudications.length > 0) return adjudications;
  }
  return undefined;
}

/**
 * Replay safety: a task whose first red checks record is already followed by
 * a fix turn (recorded under the pre-settler rule, no settler record between)
 * keeps the old loop; the pending adjudication signal is superseded by that
 * recorded turn. An unfinished fix turn's record counts the same way.
 */
export function legacyGateFixFollows(
  context: ReduceContext,
  rec: StepRecord,
): boolean {
  const at = context.owned.indexOf(rec);
  if (at < 0) return false;
  for (let i = at + 1; i < context.owned.length; i += 1) {
    const next = context.owned[i]!;
    if (next.actor !== "agent") continue;
    return !isStoppedTaskSettlerStep(next.step);
  }
  return false;
}

function isReviewOrAdjudicator(
  runtime: KernelRuntime,
  task: TaskFile | undefined,
  stepId: string,
): boolean {
  const flows = runtime.configs.process.flows;
  const named = task?.flow ? flows[task.flow]?.steps : undefined;
  const steps = named ?? Object.values(flows).flatMap((flow) => flow.steps);
  const step = steps.find((candidate) => candidate.id === stepId);
  if (step) return step.review === true || step.adjudicate !== undefined;
  return /review|adjudicat/.test(stepId);
}

/** Checks lacking a repo inherit the repo of the record reporting them. */
function withRecordRepo(
  rec: StepRecord | undefined,
  checks: readonly CheckResult[],
): CheckResult[] {
  if (rec === undefined) return [];
  const repo = rec.repo;
  return checks.map((check) =>
    check.repo === undefined && repo !== undefined ? { ...check, repo } : check,
  );
}

/**
 * The red checks `rec` answers: for a settler record, the attributed
 * failures of the nearest preceding checks or merge record with reds; for a reviewer
 * or adjudicator record, the non-infra failures of the nearest preceding
 * checks record.
 */
function redChecksOf(
  records: readonly StepRecord[],
  rec: StepRecord,
): CheckResult[] {
  const priorChecks = records.filter(
    (prior) =>
      prior.slug === rec.slug && prior.seq < rec.seq && prior.step === "checks",
  );
  let red: CheckResult[];
  if (isStoppedTaskSettlerStep(rec.step)) {
    const prior = records
      .filter(
        (candidate) =>
          candidate.slug === rec.slug &&
          candidate.seq < rec.seq &&
          (candidate.step === "checks" || candidate.step === "merge"),
      )
      .reverse()
      .find(
        (candidate) => attributedFailures(candidate.checks ?? []).length > 0,
      );
    red = prior
      ? withRecordRepo(prior, attributedFailures(prior.checks ?? []))
      : [];
  } else {
    const last = priorChecks.at(-1);
    red = withRecordRepo(
      last,
      (last?.checks ?? []).filter((check) => !check.ok && !isInfraCheck(check)),
    );
  }
  return red;
}

/**
 * The non-broken adjudications of `rec` that answer a red the task passed:
 * for a settler record, the confirmed adjudications of the charged reds of
 * the nearest preceding red checks record; for a reviewer or adjudicator
 * record, every judgement matching a red gate of the nearest preceding
 * checks record, excluding wrong-rule judgements on forbidden failures.
 */
export function confirmedAdjudications(
  runtime: KernelRuntime,
  task: TaskFile | undefined,
  records: readonly StepRecord[],
  rec: StepRecord,
  adjudications: readonly GateAdjudication[],
): GateAdjudication[] | undefined {
  if (
    !isStoppedTaskSettlerStep(rec.step) &&
    !isReviewOrAdjudicator(runtime, task, rec.step)
  )
    return undefined;
  const red = redChecksOf(records, rec);
  if (red.length === 0) return undefined;
  if (isStoppedTaskSettlerStep(rec.step)) {
    const coverage = gateAdjudicationCoverage(red, adjudications);
    return coverage.confirmed.length > 0 &&
      !redAbsentFromLandedTree(records, rec.slug, rec.seq, coverage.confirmed)
      ? coverage.confirmed
      : undefined;
  }
  const confirmed = adjudications.filter((adjudication) => {
    if (adjudication.disposition === "broken-by-task") return false;
    const matched = red.find((check) =>
      adjudicationMatchesCheck(adjudication, check),
    );
    if (!matched) return false;
    return !(
      isWrongRuleDisposition(adjudication.disposition) &&
      isForbiddenAdjudication(matched, adjudication)
    );
  });
  return confirmed.length > 0 &&
    !redAbsentFromLandedTree(records, rec.slug, rec.seq, confirmed)
    ? confirmed
    : undefined;
}

/**
 * The parsed adjudications of a settler record, their coverage of the reds
 * `rec` answers, and whether `rec` answers any red at all.
 */
export function gateAdjudicationDecision(
  records: readonly StepRecord[],
  rec: StepRecord,
): {
  adjudications: GateAdjudication[];
  coverage: GateAdjudicationCoverage;
  hasRed: boolean;
} {
  const adjudications = parseGateAdjudications(rec);
  const red = redChecksOf(records, rec);
  return {
    adjudications,
    coverage: gateAdjudicationCoverage(red, adjudications),
    hasRed: red.length > 0,
  };
}

/**
 * The ledger identities of the checks one adjudication answers: deduplicated
 * identities of checks matching both the gate and the adjudication, narrowed
 * to those whose label or fingerprint carries `test` when an entry names one,
 * falling back to all of them when none carries it.
 */
function adjudicationIdentities(
  adjudication: GateAdjudication,
  checks: readonly CheckResult[],
): GateFailureIdentity[] {
  const all: GateFailureIdentity[] = [];
  const seen = new Set<string>();
  for (const check of checks) {
    if (
      check.name !== adjudication.gate ||
      !adjudicationMatchesCheck(adjudication, check)
    )
      continue;
    for (const identity of ledgerCheckIdentities(check)) {
      const key = ledgerEntryKey(
        identity.gate,
        identity.fingerprint,
        identity.repo,
      );
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(identity);
    }
  }
  const test = adjudication.test;
  if (test === undefined) return all;
  const matched = all.filter(
    (identity) =>
      identity.label?.includes(test) || identity.fingerprint?.includes(test),
  );
  return matched.length > 0 ? matched : all;
}

/**
 * The ledger identities of the red failures each confirmed adjudication
 * answers.
 */
export function confirmedAdjudicationIdentities(
  records: readonly StepRecord[],
  rec: StepRecord,
  confirmed: readonly GateAdjudication[],
): Map<GateAdjudication, GateFailureIdentity[]> {
  const red = redChecksOf(records, rec);
  const identities = new Map<GateAdjudication, GateFailureIdentity[]>();
  for (const adjudication of confirmed) {
    identities.set(adjudication, adjudicationIdentities(adjudication, red));
  }
  return identities;
}

/**
 * One repair failure per confirmed adjudication test or ledger identity.
 */
export function adjudicationRepairFailures(
  confirmed: readonly GateAdjudication[],
  identities: ReadonlyMap<GateAdjudication, GateFailureIdentity[]>,
): CicdRepairFailure[] {
  const failures: CicdRepairFailure[] = [];
  const seen = new Set<string>();
  const add = (failure: CicdRepairFailure): void => {
    const key = `${failure.repo ?? ""}\u0000${failure.gate}\u0000${failure.test ?? ""}\u0000${failure.fingerprint ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    failures.push(failure);
  };
  for (const adjudication of confirmed) {
    if (adjudication.test !== undefined) {
      add({
        ...(adjudication.repo ? { repo: adjudication.repo } : {}),
        gate: adjudication.gate,
        test: adjudication.test,
      });
    }
    const found = identities.get(adjudication) ?? [];
    for (const identity of found) {
      add({
        ...(identity.repo ? { repo: identity.repo } : {}),
        gate: identity.gate,
        fingerprint: identity.fingerprint,
      });
    }
    if (adjudication.test === undefined && found.length === 0) {
      add({
        ...(adjudication.repo ? { repo: adjudication.repo } : {}),
        gate: adjudication.gate,
        fingerprint: UNIDENTIFIED_GATE_FAILURE,
      });
    }
  }
  return failures;
}

/**
 * Whether the adjudicated red is absent from the tree that landed: the
 * latest successful merge for the slug after the adjudicating record
 * judged every confirmed gate and carries no non-infra failure matching
 * any confirmed adjudication, or, with no such landing, a merge record
 * for the slug after the adjudicating record flagged a non-empty
 * `droppedDiff` (the red change never landed). A landing whose checks
 * never ran a confirmed gate proves nothing about that gate.
 */
function redAbsentFromLandedTree(
  records: readonly StepRecord[],
  slug: string | undefined,
  adjudicatorSeq: number,
  confirmed: readonly GateAdjudication[],
): boolean {
  if (slug === undefined) return false;
  let latest: StepRecord | undefined;
  for (const rec of records) {
    if (
      rec.slug !== slug ||
      rec.step !== "merge" ||
      rec.seq <= adjudicatorSeq ||
      rec.ok !== true ||
      rec.checks === undefined
    )
      continue;
    if (!latest || rec.seq > latest.seq) latest = rec;
  }
  if (latest) {
    const judged = confirmed.every((adjudication) =>
      latest.checks!.some((check) => check.name === adjudication.gate),
    );
    if (!judged) return false;
    return !latest.checks!.some(
      (check) =>
        !check.ok &&
        !isInfraCheck(check) &&
        confirmed.some((adjudication) =>
          adjudicationMatchesCheck(adjudication, check),
        ),
    );
  }
  return records.some(
    (rec) =>
      rec.slug === slug &&
      rec.step === "merge" &&
      rec.seq > adjudicatorSeq &&
      (rec.droppedDiff?.length ?? 0) > 0,
  );
}
