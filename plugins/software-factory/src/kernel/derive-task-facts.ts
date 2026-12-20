/**
 * The derive facts: the default flow catalog, the reduction shape, the last
 * terminal fact a slug's records carry, and the small pure predicates a
 * reduction reads (revision start, phase after a step, empty-diff, merge gate
 * names, recovery seals).
 */
import type { CheckResult } from "../core/checks/types.js";
import { makeCause } from "./cause.js";
import { DEFAULT_CHANGE_REQUESTS } from "./change-request-default.js";
import type {
  PendingChecks,
  TaskReduction,
  TerminalFact,
} from "./derive-types.js";
import { attributedFailures, checksAttributed, isInfraCheck } from "./gates.js";
import { agentSteps, isAdjudicatorStep } from "./review.js";
import { SPIKE_REPORT_CHECK, spikeReportPath } from "./spike-report.js";
import type {
  Cause,
  FlowDefinition,
  StepRecord,
  TaskFile,
  TaskKind,
  TaskPhase,
} from "./types.js";

export { revisionStart } from "./revision-start.js";

export const DEFAULT_FLOWS: Record<string, FlowDefinition> = {
  "implement-review": {
    steps: [
      {
        id: "implement",
        prompt: "implementer",
        alias: "implementer",
        schema: "implement",
      },
      {
        id: "qa",
        prompt: "qa",
        alias: "qa",
        qa: true,
        changeRequests: DEFAULT_CHANGE_REQUESTS,
        deliverable: "verdict",
      },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        changeRequests: DEFAULT_CHANGE_REQUESTS,
      },
      { id: "resolve", prompt: "resolve", alias: "steward" },
    ],
  },
  "just-implement": {
    steps: [
      {
        id: "implement",
        prompt: "implementer",
        alias: "implementer",
        schema: "implement",
      },
      { id: "resolve", prompt: "resolve", alias: "steward" },
    ],
  },
  spike: {
    steps: [
      {
        id: "implement",
        prompt: "implementer",
        alias: "implementer",
        schema: "implement",
      },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        changeRequests: 0,
      },
    ],
  },
};

/**
 * The last terminal fact a slug's records carry. The single source for
 * terminal rules: `reduceTask` and the store's unreadable-file check both
 * read through here, so a change to what counts as terminal lands once.
 * Records are filtered by slug; callers may pass the whole store.
 * An unreadable file cannot supply `kind`, so the default is `development`:
 * a spike merge then reads as `merged`, but spike flows finish rather than
 * merge, so the default holds in practice.
 */

export function terminalFactFromRecords(
  records: StepRecord[],
  slug: string,
  kind: TaskKind = "development",
): TerminalFact | null {
  let out: TerminalFact | null = null;
  for (const rec of records) {
    if (rec.slug !== slug || !rec.endedAt) continue;
    const fact = terminalOf(rec, kind);
    if (fact) out = fact;
  }
  return out;
}

/** The terminal fact one ended record carries, or null for a non-terminal step. */
function terminalOf(rec: StepRecord, kind: TaskKind): TerminalFact | null {
  if (rec.step === "park") {
    return {
      status: "parked",
      cause:
        rec.cause ?? makeCause("unknown", "parked without a recorded cause"),
      ...(rec.parkEvidence !== undefined
        ? { parkEvidence: rec.parkEvidence }
        : {}),
    };
  }
  if (rec.step === "cancel") {
    return {
      status: "cancelled",
      cause:
        rec.cause ?? makeCause("unknown", "cancelled without a recorded cause"),
    };
  }
  if (rec.step === "merge" && rec.ok === true) {
    return {
      status: kind === "spike" ? "finished" : "merged",
      commit: rec.commit,
    };
  }
  if (rec.step === "finish" && rec.ok === true) {
    return { status: "finished", commit: rec.commit };
  }
  return null;
}

export function phaseAfter(
  flow: FlowDefinition,
  index: number,
  kind: TaskFile["kind"],
): TaskPhase {
  const steps = agentSteps(flow);
  // An adjudicator never follows a verdict that did not request changes, so
  // the normal sequence steps over it; derive selects it explicitly from the
  // review's `changes` branch.
  let at = index;
  while (at < steps.length && isAdjudicatorStep(steps[at])) at += 1;
  if (at >= steps.length) return kind === "spike" ? "finish" : "merge";
  return steps[at]!.id;
}

export function committedNothing(
  task: TaskFile,
  rec: StepRecord,
  priorTree: string | undefined,
): boolean {
  if (
    task.kind === "spike" ||
    task.nogit === true ||
    rec.outcome?.status !== "done" ||
    rec.tree === undefined
  )
    return false;
  if (priorTree !== undefined) return rec.tree === priorTree;
  return rec.commit !== undefined && rec.commit === rec.base;
}

/**
 * The merge-gate names the record charges the task: its close-time
 * attribution when the record carries the stamp. An older record reads the
 * cause, which lists only the new failures; its checks also carry inherited
 * reds, so the cause stays the identity there.
 */
export function mergeGateNames(rec: StepRecord): string[] {
  if (checksAttributed(rec.checks))
    return attributedFailures(rec.checks)
      .filter((check) => !isInfraCheck(check))
      .map((check) => check.name);
  const cause = rec.cause?.kind === "gates" ? rec.cause.detail : "";
  const names = cause
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  return names.filter((name) => rec.checks?.some((c) => c.name === name));
}

/**
 * The red checks a merge gate failure names, as `name (summary)`. Records
 * without checks keep the plain cause.
 */
export function redChecksText(rec: StepRecord): string | undefined {
  const red: string[] = [];
  for (const name of mergeGateNames(rec)) {
    const check = rec.checks?.find((c) => c.name === name);
    if (check) red.push(`${check.name} (${check.summary})`);
  }
  return red.length > 0 ? red.join(", ") : undefined;
}

/**
 * The actionable red task checks as `name (summary)`. Unstartable gates are
 * not a verdict on the task, so they never name the fix turn's cause.
 */
export function failingChecksText(
  red: readonly CheckResult[],
): string | undefined {
  const actionable = red.filter((c) => !isInfraCheck(c));
  if (actionable.length === 0) return undefined;
  return actionable.map((c) => `${c.name} (${c.summary})`).join(", ");
}

/** Sorted actionable failing names for the deferred empty-fix comparison. */
export function failingNames(red: readonly CheckResult[]): string[] {
  return red
    .filter((c) => !isInfraCheck(c))
    .map((c) => c.name)
    .sort();
}

/** The exhausted gates named in a park; a missing spike report names its path. */
export function parkedGateNames(
  task: TaskFile,
  red: readonly CheckResult[],
): string {
  const names = failingNames(red).map((name) =>
    name === SPIKE_REPORT_CHECK
      ? `${name} (${spikeReportPath(task.slug)})`
      : name,
  );
  return names.join(", ") || "failing checks";
}

/**
 * The distinct finding lines a cleanliness red reports. The check's output is
 * a set of finding lines, not a step position: the same line is the same
 * finding across turns, and a new line is a new one.
 */
export function cleanlinessLines(red: readonly CheckResult[]): string[] {
  const lines = red
    .filter((check) => check.name === "cleanliness")
    .flatMap((check) => check.output.split("\n"))
    .map((line) => line.trim())
    .filter(Boolean);
  return [...new Set(lines)];
}

/** Whether the red's every cleanliness line is one the author's reply accepted. */
export function everyCleanlinessLineAccepted(
  red: readonly CheckResult[],
  accepted: readonly string[],
): boolean {
  const lines = cleanlinessLines(red);
  if (lines.length === 0) return false;
  const acceptedLines = new Set(accepted);
  return lines.every((line) => acceptedLines.has(line));
}

/** Whether the follow-up red names the same actionable set as the red that sent the fix. */
export function sameFailingSet(
  red: readonly CheckResult[],
  prior: readonly string[],
): boolean {
  const names = failingNames(red);
  return (
    names.length === prior.length && names.every((name, i) => name === prior[i])
  );
}
