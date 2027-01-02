/**
 * `factory since`: what happened in a goal after a record seq or an instant —
 * tasks first touched, concerns raised, rework done and landings. The window
 * filter and the concern walk come from the shared scan, so this report and
 * the dashboard read the same records the same way.
 */

import { formatCause } from "./cause.js";
import { launchKindOf } from "./launch-kind.js";
import { DEFAULT_ROLE_BY_STEP, roleOf } from "./metrics.js";
import { qaOutput, reviewOutput } from "./output-kind.js";
import { bySeq } from "./record-time.js";
import {
  deliveredConcerns,
  firstBySlug,
  inWindow,
  windowRecords,
} from "./record-window.js";
import type { SinceBound } from "./record-window-types.js";
import type {
  SinceBaseAdvance,
  SinceConcern,
  SinceDebtRecord,
  SinceFailedThenGreen,
  SinceImplementRound,
  SinceLanding,
  SincePriorSignal,
  SinceQaRelaunch,
  SinceRecordRef,
  SinceReport,
  SinceTaskTouched,
} from "./since-types.js";
import { recordDirName, recordPath } from "./store.js";
import type { State, StepRecord, TaskFile } from "./types.js";

/** Gate-running steps whose red-then-green cycle counts as rework. */
const GATE_STEPS: ReadonlySet<string> = new Set([
  "checks",
  "merge-checks",
  "merge",
]);

/** Terminal steps a landing row reports. */
const LANDING_STEPS: ReadonlySet<string> = new Set([
  "merge",
  "park",
  "finish",
  "cancel",
]);

interface SinceInput {
  goal: string;
  since: string;
  bound: SinceBound;
  tasks: readonly TaskFile[];
  records: readonly StepRecord[];
  state: State;
  /** Step id -> role, from the process flow config. */
  roleByStep?: Record<string, string>;
}

/** A seq as the record ids print it: five digits, zero-padded. */
export function pad(seq: number): string {
  return String(seq).padStart(5, "0");
}

function refOf(record: StepRecord): SinceRecordRef {
  return {
    seq: record.seq,
    id: recordDirName(record.seq, record),
    record: recordPath(record),
    step: record.step,
    round: record.round,
    startedAt: record.startedAt,
    ...(record.slug !== undefined ? { slug: record.slug } : {}),
  };
}

function failedGateNames(record: StepRecord): string[] {
  return (record.checks ?? [])
    .filter((check) => check.ok === false)
    .map((check) => check.name);
}

function tasksTouched(
  sorted: readonly StepRecord[],
  bound: SinceBound,
  tasks: readonly TaskFile[],
  state: State,
): SinceTaskTouched[] {
  const titles = new Map(tasks.map((task) => [task.slug, task.title]));
  const touched: SinceTaskTouched[] = [];
  for (const [slug, first] of firstBySlug(sorted)) {
    if (!inWindow(first, bound)) continue;
    touched.push({
      slug,
      title: titles.get(slug) ?? slug,
      state: state.tasks[slug]?.status ?? "unknown",
      first: refOf(first),
    });
  }
  return touched.sort((a, b) => a.first.seq - b.first.seq);
}

function concernsRaised(window: readonly StepRecord[]): SinceConcern[] {
  return deliveredConcerns(window).map(({ record, concern }) => ({
    ...(concern.id !== undefined ? { id: concern.id } : {}),
    kind: concern.kind,
    text: concern.text,
    ...(concern.evidence !== undefined ? { evidence: concern.evidence } : {}),
    step: record.step,
    ...(record.slug !== undefined ? { slug: record.slug } : {}),
    debtRecord: record.step === "debt",
    record: refOf(record),
  }));
}

function debtRecords(window: readonly StepRecord[]): SinceDebtRecord[] {
  return window
    .filter(
      (record): record is StepRecord & { slug: string } =>
        record.step === "debt" && record.slug !== undefined,
    )
    .map((record) => ({
      slug: record.slug,
      debts: (record.outcome?.concerns ?? []).filter(
        (concern) => concern.dismiss !== "immaterial",
      ).length,
      summary: record.outcome?.summary ?? "",
      record: refOf(record),
    }));
}

/**
 * How decisive one prior-round record is for the rework round that follows:
 * QA findings first, then red gates, then a rejecting review.
 */
function priorScore(
  record: StepRecord,
  roleByStep: Record<string, string>,
): number {
  const role = roleOf(record, roleByStep);
  if (
    role === "qa" &&
    (record.launchKind ?? launchKindOf(record)) === "qa-finding"
  )
    return 0;
  if (GATE_STEPS.has(record.step) && record.ok === false) return 1;
  if (role === "reviewer" && reviewOutput.requestsChanges(record.outcome))
    return 2;
  if (role === "qa" || role === "reviewer") return 3;
  return 4;
}

/** The prior round's most decisive record for one slug and round. */
function priorRoundSignal(
  sorted: readonly StepRecord[],
  slug: string,
  round: number,
  roleByStep: Record<string, string>,
): StepRecord | undefined {
  let best: StepRecord | undefined;
  for (const record of sorted) {
    if (record.slug !== slug || record.round !== round - 1) continue;
    if (
      best === undefined ||
      priorScore(record, roleByStep) < priorScore(best, roleByStep) ||
      (priorScore(record, roleByStep) === priorScore(best, roleByStep) &&
        record.seq > best.seq)
    )
      best = record;
  }
  return best;
}

function priorCause(
  prior: StepRecord,
  roleByStep: Record<string, string>,
): string {
  const at = `${prior.step} ${pad(prior.seq)}`;
  const qa =
    roleOf(prior, roleByStep) === "qa"
      ? qaOutput.qaReport(prior.outcome)
      : undefined;
  if (qa !== undefined && qa.findings.length > 0)
    return `${at}: ${qa.findings.length} finding(s)`;
  const verdict = reviewOutput.verdictOf(prior.outcome);
  if (verdict !== undefined) return `${at}: verdict ${verdict}`;
  if (prior.ok === false) {
    const gates = failedGateNames(prior);
    const cause =
      prior.cause !== undefined ? ` ${formatCause(prior.cause)}` : "";
    const gateText = gates.length > 0 ? ` (${gates.join(", ")})` : "";
    return `${at}: failed${cause}${gateText}`;
  }
  return at;
}

function implementRounds(
  sorted: readonly StepRecord[],
  window: readonly StepRecord[],
  roleByStep: Record<string, string>,
): SinceImplementRound[] {
  const rounds: SinceImplementRound[] = [];
  for (const record of window) {
    if (roleOf(record, roleByStep) !== "implementer" || record.round < 2)
      continue;
    if (record.slug === undefined) continue;
    const prior = priorRoundSignal(
      sorted,
      record.slug,
      record.round,
      roleByStep,
    );
    rounds.push({
      slug: record.slug,
      round: record.round,
      cause:
        prior === undefined
          ? "no earlier round in history"
          : priorCause(prior, roleByStep),
      record: refOf(record),
      ...(prior !== undefined
        ? {
            prior: {
              ...refOf(prior),
              ...(reviewOutput.verdictOf(prior.outcome) !== undefined
                ? { verdict: reviewOutput.verdictOf(prior.outcome)! }
                : {}),
              ...(prior.ok !== undefined ? { ok: prior.ok } : {}),
            } satisfies SincePriorSignal,
          }
        : {}),
    });
  }
  return rounds;
}

function qaRelaunches(
  window: readonly StepRecord[],
  roleByStep: Record<string, string>,
): SinceQaRelaunch[] {
  const relaunches: SinceQaRelaunch[] = [];
  for (const record of window) {
    if (roleOf(record, roleByStep) !== "qa" || record.slug === undefined)
      continue;
    if ((record.launchKind ?? launchKindOf(record)) !== "qa-finding") continue;
    const findings = qaOutput.qaReport(record.outcome)?.findings ?? [];
    relaunches.push({
      slug: record.slug,
      findings: findings.length,
      ...(findings.length > 0 && findings[0] !== undefined
        ? { firstFinding: findings[0] }
        : {}),
      record: refOf(record),
    });
  }
  return relaunches;
}

function failedThenGreen(
  sorted: readonly StepRecord[],
  bound: SinceBound,
): SinceFailedThenGreen[] {
  const pairs: SinceFailedThenGreen[] = [];
  const lastFailed = new Map<string, StepRecord>();
  for (const record of sorted) {
    if (!GATE_STEPS.has(record.step) || record.slug === undefined) continue;
    const key = `${record.slug} ${record.step}`;
    if (record.ok === false) {
      lastFailed.set(key, record);
    } else if (record.ok === true) {
      const failed = lastFailed.get(key);
      lastFailed.delete(key);
      if (failed !== undefined && inWindow(record, bound)) {
        pairs.push({
          slug: record.slug,
          step: record.step,
          ...(failed.cause !== undefined ? { cause: failed.cause } : {}),
          failedGates: failedGateNames(failed),
          failed: refOf(failed),
          green: refOf(record),
        });
      }
    }
  }
  return pairs;
}

function baseAdvances(
  sorted: readonly StepRecord[],
  window: readonly StepRecord[],
  bound: SinceBound,
): SinceBaseAdvance[] {
  const bySlug = new Map<string, StepRecord[]>();
  for (const record of sorted) {
    if (record.slug === undefined) continue;
    const list = bySlug.get(record.slug) ?? [];
    list.push(record);
    bySlug.set(record.slug, list);
  }
  const advances: SinceBaseAdvance[] = [];
  for (const record of window) {
    if (record.step !== "base-advance" || record.slug === undefined) continue;
    const earlier = (bySlug.get(record.slug) ?? []).filter(
      (candidate) => candidate.seq < record.seq,
    );
    const prev = earlier.at(-1)?.seq;
    const merges = sorted
      .filter(
        (candidate) =>
          candidate.step === "merge" &&
          candidate.ok === true &&
          candidate.seq < record.seq &&
          (prev === undefined
            ? inWindow(candidate, bound)
            : candidate.seq > prev),
      )
      .map((candidate) => candidate.seq);
    advances.push({ slug: record.slug, merges, record: refOf(record) });
  }
  return advances;
}

function landings(window: readonly StepRecord[]): SinceLanding[] {
  const rows: SinceLanding[] = [];
  for (const record of window) {
    if (!LANDING_STEPS.has(record.step) || record.slug === undefined) continue;
    rows.push({
      slug: record.slug,
      step: record.step as SinceLanding["step"],
      ...(record.ok !== undefined ? { ok: record.ok } : {}),
      ...(record.cause !== undefined ? { cause: record.cause } : {}),
      ...(record.commit !== undefined ? { commit: record.commit } : {}),
      record: refOf(record),
    });
  }
  return rows;
}

/** Derives the whole `since` answer from the goal's records and state. */
export function collectSince(input: SinceInput): SinceReport {
  const sorted = [...input.records].sort(bySeq);
  const window = windowRecords(sorted, input.bound);
  const roleByStep = { ...DEFAULT_ROLE_BY_STEP, ...(input.roleByStep ?? {}) };
  const rows = landings(window);
  const landed = (step: SinceLanding["step"]): SinceLanding[] =>
    rows.filter((row) => row.step === step);
  return {
    goal: input.goal,
    since: input.since,
    boundKind: input.bound.kind,
    window: {
      from: window.at(0)?.seq ?? 0,
      to: window.at(-1)?.seq ?? 0,
      count: window.length,
    },
    tasksTouched: tasksTouched(sorted, input.bound, input.tasks, input.state),
    concerns: concernsRaised(window),
    debtRecords: debtRecords(window),
    rework: {
      implementRounds: implementRounds(sorted, window, roleByStep),
      qaRelaunches: qaRelaunches(window, roleByStep),
      failedThenGreen: failedThenGreen(sorted, input.bound),
      baseAdvances: baseAdvances(sorted, window, input.bound),
    },
    landings: {
      merges: landed("merge"),
      parks: landed("park"),
      finishes: landed("finish"),
      cancels: landed("cancel"),
    },
  };
}
