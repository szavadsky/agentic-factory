/**
 * Gate adjudications (FlakyGateFailure): a settler, a reviewer or an
 * adjudicator may confirm a red gate on the task's tree as flaky,
 * pre-existing or unrelated. The derivation lets a task merge past reds an
 * adjudicating record covers that way; `settleGateAdjudications` opens the
 * one urgent CI/CD repair task for each confirming record, once. Entries the
 * strict schema rejects confirm nothing.
 */
import path from "node:path";
import type { CheckResult, Finding } from "../core/checks/types.js";
import { openCicdRepair } from "./cicd-repair.js";
import type { ReduceContext } from "./derive-types.js";
import type { GateAdjudicationCoverage } from "./gate-adjudication-types.js";
import { attributedFailures, isInfraCheck } from "./gates.js";
import { isStoppedTaskSettlerStep } from "./pending-signal.js";
import { isIntegrateOutcome } from "./task-ending.js";
import { recordDirName } from "./store.js";
import {
  type GateAdjudication,
  gateAdjudicationSchema,
  type KernelRuntime,
  type State,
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

function errorFindings(check: CheckResult): Finding[] {
  const details = check.details;
  if (!details || typeof details !== "object") return [];
  const findings = (details as { findings?: unknown }).findings;
  if (!Array.isArray(findings)) return [];
  const errors: Finding[] = [];
  for (const finding of findings) {
    if (typeof finding !== "object" || finding === null) continue;
    if ((finding as Partial<Finding>).severity === "error")
      errors.push(finding as Finding);
  }
  return errors;
}

/** One matchable label per error finding: `file > rule`, or the rule alone. */
function findingUnits(check: CheckResult): string[] {
  return errorFindings(check).map((finding) => {
    const name = finding.rule ?? finding.message;
    return finding.file ? `${finding.file} > ${name}` : name;
  });
}

/**
 * Every text a failing check names its failures with: the findings' file,
 * rule and fingerprint, the summary, any recorded flakes, and the output
 * lines. A `test` judgement matches when one of these texts contains it.
 */
function checkTexts(check: CheckResult): string[] {
  const texts: string[] = [];
  for (const finding of errorFindings(check)) {
    if (finding.file) texts.push(finding.file);
    if (finding.rule) texts.push(finding.rule);
    if (finding.fingerprint) texts.push(finding.fingerprint);
  }
  texts.push(check.summary, ...(check.flaky ?? []));
  texts.push(...check.output.split("\n"));
  return texts;
}

function adjudicationMatchesCheck(
  adjudication: GateAdjudication,
  check: CheckResult,
): boolean {
  if (adjudication.gate !== check.name) return false;
  const test = adjudication.test;
  if (test === undefined) return true;
  return checkTexts(check).some((text) => text.includes(test));
}

/**
 * Coverage of a charged red set by adjudications, matched by gate id and,
 * when an entry names a `test`, against that check's failing tests and
 * details: every error finding of a check needs a covering entry without a
 * `test` or whose `test` the finding's label contains. A covering
 * broken-by-task entry makes the whole set broken, however flaky the rest.
 */
export function gateAdjudicationCoverage(
  red: readonly CheckResult[],
  adjudications: readonly GateAdjudication[],
): GateAdjudicationCoverage {
  const covering: GateAdjudication[] = [];
  let covered = red.length > 0;
  for (const check of red) {
    const candidates = adjudications.filter(
      (adjudication) => adjudication.gate === check.name,
    );
    const units = findingUnits(check);
    if (units.length > 0) {
      for (const unit of units) {
        const matchers = candidates.filter(
          (adjudication) =>
            adjudication.test === undefined || unit.includes(adjudication.test),
        );
        if (matchers.length === 0) covered = false;
        else covering.push(...matchers);
      }
      continue;
    }
    const matchers = candidates.filter((adjudication) =>
      adjudicationMatchesCheck(adjudication, check),
    );
    if (matchers.length === 0) covered = false;
    else covering.push(...matchers);
  }
  const confirmed: GateAdjudication[] = [];
  const seen = new Set<string>();
  for (const adjudication of covering) {
    if (adjudication.disposition === "broken-by-task") continue;
    const key = JSON.stringify([
      adjudication.gate,
      adjudication.test ?? "",
      adjudication.disposition,
      adjudication.evidence,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    confirmed.push(adjudication);
  }
  return {
    covered,
    broken: covering.some(
      (adjudication) => adjudication.disposition === "broken-by-task",
    ),
    confirmed,
  };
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

/**
 * The non-broken adjudications of `rec` that answer a red the task passed:
 * for a settler record, full coverage of the charged reds of the nearest
 * preceding red checks record; for a reviewer or adjudicator record, every
 * judgement matching a red gate of the nearest preceding checks record.
 */
function confirmedAdjudications(
  runtime: KernelRuntime,
  task: TaskFile | undefined,
  records: readonly StepRecord[],
  rec: StepRecord,
  adjudications: readonly GateAdjudication[],
): GateAdjudication[] | undefined {
  const priorChecks = records.filter(
    (prior) =>
      prior.slug === rec.slug && prior.seq < rec.seq && prior.step === "checks",
  );
  if (isStoppedTaskSettlerStep(rec.step)) {
    const red = [...priorChecks]
      .reverse()
      .find((prior) => attributedFailures(prior.checks).length > 0);
    if (!red) return undefined;
    const coverage = gateAdjudicationCoverage(
      attributedFailures(red.checks),
      adjudications,
    );
    return coverage.covered &&
      !coverage.broken &&
      !redAbsentFromLandedTree(records, rec.slug, rec.seq, coverage.confirmed)
      ? coverage.confirmed
      : undefined;
  }
  if (!isReviewOrAdjudicator(runtime, task, rec.step)) return undefined;
  const reds = (priorChecks.at(-1)?.checks ?? []).filter(
    (check) => !check.ok && !isInfraCheck(check),
  );
  if (reds.length === 0) return undefined;
  const confirmed = adjudications.filter(
    (adjudication) =>
      adjudication.disposition !== "broken-by-task" &&
      reds.some((check) => adjudicationMatchesCheck(adjudication, check)),
  );
  return confirmed.length > 0 &&
    !redAbsentFromLandedTree(records, rec.slug, rec.seq, confirmed)
    ? confirmed
    : undefined;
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

function adjudicationRecordDir(
  runtime: KernelRuntime,
  rec: StepRecord,
): string | undefined {
  const recordsDir = runtime.store.recordsDir;
  if (typeof recordsDir !== "string" || recordsDir.length === 0) {
    return undefined;
  }
  return path.join(recordsDir, recordDirName(rec.seq, rec));
}

function adjudicationTask(
  runtime: KernelRuntime,
  rec: StepRecord,
  slug: string,
  confirmed: readonly GateAdjudication[],
) {
  const first = confirmed[0]!;
  const adjudications = confirmed.map((adjudication) => {
    const label = adjudication.test
      ? `${adjudication.gate}/${adjudication.test}`
      : adjudication.gate;
    return `${label}: ${adjudication.disposition} — ${adjudication.evidence}`;
  });
  const adjudicationRecord = adjudicationRecordDir(runtime, rec);
  const named = first.test ? `${first.gate}/${first.test}` : first.gate;
  return {
    kind:
      first.disposition === "flaky" ? ("flaky" as const) : ("failing" as const),
    cause: `${named}: ${first.disposition} — ${first.evidence} (confirmed by ${rec.step} on ${slug})`,
    tests: [
      ...new Set(
        confirmed.flatMap((adjudication) =>
          adjudication.test ? [adjudication.test] : [],
        ),
      ),
    ],
    evidence: {
      adjudications,
      ...(adjudicationRecord !== undefined ? { adjudicationRecord } : {}),
    },
  };
}

/**
 * Opens one urgent repair task per record whose confirmed adjudications let
 * its task past a red gate. Idempotent per record: a task already carrying
 * the record's `gate-adjudication <seq>` source is never opened twice, and
 * the repair task itself never blocks dispatch.
 */
export async function settleGateAdjudications(
  runtime: KernelRuntime,
  snapshot: State,
): Promise<void> {
  const tasks = await runtime.store.listTasks();
  const records = [...(await runtime.store.listRecords())].sort(
    (a, b) => a.seq - b.seq,
  );
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  const opened = new Set(
    tasks
      .map((task) => task.source)
      .filter((source) => source.startsWith("gate-adjudication ")),
  );
  const known = snapshot.tasks;
  for (const rec of records) {
    if (!rec.slug || !isIntegrateOutcome(rec.outcome)) continue;
    const slug = rec.slug;
    if (rec.outcome!.verdict === "reject") continue;
    if (Object.keys(known).length > 0 && !(slug in known)) continue;
    const source = `gate-adjudication ${rec.seq}`;
    if (opened.has(source)) continue;
    const parsedAdjudications = parseGateAdjudications(rec);
    if (parsedAdjudications.length === 0) continue;
    const confirmed = confirmedAdjudications(
      runtime,
      bySlug.get(slug),
      records,
      rec,
      parsedAdjudications,
    );
    if (!confirmed || confirmed.length === 0) continue;
    const task = adjudicationTask(runtime, rec, slug, confirmed);
    await openCicdRepair(runtime, { concernSeq: rec.seq, ...task, source });
    opened.add(source);
  }
}
