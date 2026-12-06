import { recordPath } from "./store.js";
import { quotes as sameFinding } from "./text-match.js";
import type { Outcome, StepRecord } from "./types.js";
import {
  type QaCatch,
  type QaCatchSource,
  type QaCatches,
  type QaReport,
} from "./qa-types.js";
export type { QaCatchSource, QaCatches } from "./qa-types.js";
export { qaOutcomeSchema } from "./outcome-schemas.js";

/** Maximum number of QA findings sampled in metrics and totals. */
export const MAX_QA_CATCH_SAMPLES = 20;

/**
 * The QA report a record carries, or undefined when it carries none or a
 * malformed one. Records are read from disk, so this guard never trusts the
 * shape the writer should have produced.
 */
export function qaReportOf(outcome: Outcome | undefined): QaReport | undefined {
  if (!outcome) return undefined;
  const qa = (outcome as Outcome & { qa?: unknown }).qa;
  if (typeof qa !== "object" || qa === null) return undefined;
  const report = qa as { verdict?: unknown; findings?: unknown };
  if (report.verdict !== "accept" && report.verdict !== "changes")
    return undefined;
  const findings = Array.isArray(report.findings)
    ? report.findings.filter(
        (finding): finding is string =>
          typeof finding === "string" && finding.trim() !== "",
      )
    : [];
  return { verdict: report.verdict, findings };
}

function normalizeFinding(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/** One earlier finding with the record position that delivered it. */
interface FindingEvidence {
  task: string;
  seq: number;
  text: string;
}

function failedGateTexts(rec: StepRecord): string[] {
  return (rec.checks ?? [])
    .filter((check) => check.ok === false)
    .map(
      (check) =>
        `${check.name}: ${check.summary}${check.output ? `\n${check.output}` : ""}`,
    );
}

/** Failed checks before the QA turn: what the gates already caught. */
function gateFailures(records: readonly StepRecord[]): FindingEvidence[] {
  return records.flatMap((rec) =>
    failedGateTexts(rec).map((text) => ({
      task: rec.slug ?? "",
      seq: rec.seq,
      text: normalizeFinding(text),
    })),
  );
}

/** A reviewer's numbered summary findings, the protocol the review prompt asks for. */
function numberedFindings(summary: string): string[] {
  return summary.split(/\r?\n/).flatMap((line) => {
    const numbered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    return numbered ? [numbered[1]!.trim()] : [];
  });
}

/** Reviewer findings before the QA turn: what the reviewer already caught. The flow step's role identifies rebound/custom review steps. */
function reviewerFindings(
  records: readonly StepRecord[],
  roleByStep?: Record<string, string>,
): FindingEvidence[] {
  return records.flatMap((rec) => {
    if (rec.step !== "review" && roleByStep?.[rec.step] !== "reviewer")
      return [];
    const texts = [
      ...numberedFindings(rec.outcome?.summary ?? ""),
      ...(rec.outcome?.findings ?? []),
    ];
    return texts.map((text) => ({
      task: rec.slug ?? "",
      seq: rec.seq,
      text: normalizeFinding(text),
    }));
  });
}

function isQaRecord(
  rec: StepRecord,
  roleByStep?: Record<string, string>,
): boolean {
  return (
    rec.slug !== undefined &&
    (rec.step === "qa" ||
      roleByStep?.[rec.step] === "qa" ||
      qaReportOf(rec.outcome) !== undefined)
  );
}

function quotedBefore(
  evidence: readonly FindingEvidence[],
  task: string,
  finding: string,
  seq: number,
): boolean {
  const text = normalizeFinding(finding);
  return evidence.some(
    (entry) =>
      entry.task === task && entry.seq < seq && sameFinding(entry.text, text),
  );
}

function quotedAfter(
  evidence: readonly FindingEvidence[],
  task: string,
  finding: string,
  seq: number,
): boolean {
  const text = normalizeFinding(finding);
  return evidence.some(
    (entry) =>
      entry.task === task && entry.seq > seq && sameFinding(entry.text, text),
  );
}

/**
 * Who else carried a QA finding: a gate failure or reviewer finding from an
 * earlier turn, or a reviewer repeat after the QA turn. The reviewer runs after
 * QA, so only its later repeat can settle whether QA was alone.
 */
function alsoCaughtBy(
  gates: readonly FindingEvidence[],
  reviewers: readonly FindingEvidence[],
  task: string,
  seq: number,
  finding: string,
): QaCatchSource {
  if (quotedBefore(gates, task, finding, seq)) return "gate";
  if (quotedBefore(reviewers, task, finding, seq)) return "reviewer";
  if (quotedAfter(reviewers, task, finding, seq)) return "reviewer-after";
  return "none";
}

interface QaCatchAccumulator {
  seen: Set<string>;
  byTask: Record<string, number>;
  sample: QaCatch[];
  count: number;
  total: number;
}

function addQaCatch(
  acc: QaCatchAccumulator,
  gates: readonly FindingEvidence[],
  reviewers: readonly FindingEvidence[],
  rec: StepRecord,
  finding: string,
  limit: number,
): void {
  const task = rec.slug!;
  const key = `${task}\u0000${normalizeFinding(finding)}`;
  if (acc.seen.has(key)) return;
  acc.seen.add(key);
  acc.total += 1;
  const source = alsoCaughtBy(gates, reviewers, task, rec.seq, finding);
  if (source === "none") {
    acc.byTask[task] = (acc.byTask[task] ?? 0) + 1;
    acc.count += 1;
  }
  if (acc.sample.length < limit) {
    acc.sample.push({
      task,
      finding,
      record: recordPath(rec),
      round: rec.round,
      alsoCaughtBy: source,
    });
  }
}

/**
 * Classifies each distinct QA finding by who else carried it: a gate failure or
 * reviewer finding before the QA turn, or a reviewer repeat after it. Only a
 * finding nobody else carried is QA-only. A finding raised in several QA rounds
 * stays one catch: its first QA occurrence is the one classified, and later
 * duplicates are dropped. Every task with a QA record is in `byTask`, zero included.
 * @param roleByStep flow step id -> prompt role (from rolesByStep); identifies review/QA steps whose ids are unconventional or whose aliases are rebound
 */
export function qaCatches(
  records: readonly StepRecord[],
  limit = MAX_QA_CATCH_SAMPLES,
  roleByStep?: Record<string, string>,
): QaCatches {
  const qaRecords = records
    .filter((rec) => isQaRecord(rec, roleByStep))
    .sort((a, b) => a.seq - b.seq);
  const acc: QaCatchAccumulator = {
    seen: new Set<string>(),
    byTask: {},
    sample: [],
    count: 0,
    total: 0,
  };
  for (const task of [...new Set(qaRecords.map((rec) => rec.slug!))].sort())
    acc.byTask[task] = 0;

  const gates = gateFailures(records);
  const reviewers = reviewerFindings(records, roleByStep);
  for (const rec of qaRecords) {
    const report = qaReportOf(rec.outcome);
    if (!report) continue;
    for (const finding of report.findings) {
      addQaCatch(acc, gates, reviewers, rec, finding, limit);
    }
  }

  return {
    total: acc.total,
    count: acc.count,
    byTask: acc.byTask,
    sample: acc.sample,
  };
}
