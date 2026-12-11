/** One-line deterministic summaries for collapsed pack sections. */

import type { ReportView } from "../types.js";
import { depWaiting, recordedHash, short } from "./append.js";
import {
  formatDeltaMs,
  formatDurationMs,
  pluralSharedTests,
  pluralTests,
} from "./append-test-runtimes.js";
import { formatScope } from "./code-map.js";
import type { ContextPackInput, PackSection } from "./types.js";

function plural(count: number, singular: string, pluralWord: string): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

function summarizePathSection(input: ContextPackInput): string {
  return `hashes: goal-start ${recordedHash(input.goalStartHash)}, last ${recordedHash(input.lastIterationHash)}, head ${short(input.headHash)}; intent, plan, checkout`;
}

function summarizeTasks(input: ContextPackInput, view: ReportView): string {
  const epics = Object.keys(input.state.epics).filter(
    (name) => input.epic === undefined || name === input.epic,
  );
  const done = epics.filter((name) => input.state.epics[name]!.done).length;
  const epicText =
    epics.length === 0
      ? ""
      : `; ${plural(epics.length, "epic", "epics")} (${done} done)`;
  const statusCounts: Array<[string, number]> = [
    ["pending", view.tasks.filter((task) => task.status === "pending").length],
    ["ready", view.tasks.filter((task) => task.status === "ready").length],
    ["running", view.tasks.filter((task) => task.status === "running").length],
    ["parked", view.groups.parked.length],
  ];
  const open = statusCounts.reduce((sum, [, count]) => sum + count, 0);
  if (open === 0) return `no open tasks yet${epicText}`;
  const breakdown = statusCounts
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${count} ${status}`)
    .join(", ");
  return `${plural(open, "open task", "open tasks")} (${breakdown})${epicText}`;
}

function summarizeParked(view: ReportView): string {
  const parked = view.groups.parked;
  return `${parked.length} parked ${parked.length === 1 ? "task" : "tasks"}: ${parked.map((t) => t.slug).join(", ")}`;
}

function summarizeEscalation(input: ContextPackInput): string {
  const escalation = input.escalation;
  if (!escalation) return "none";
  return `${escalation.slug} parked for architecture; branch ${escalation.branch} at ${short(escalation.head)}`;
}

function summarizePending(
  input: ContextPackInput,
  view: ReportView,
  deps: ReadonlyMap<string, readonly string[]>,
): string {
  let waiting = 0;
  for (const task of view.groups.pending) {
    const blocked = (deps.get(task.slug) ?? []).some((dep) => {
      return depWaiting(input.state.tasks, dep);
    });
    if (blocked) waiting += 1;
  }
  const ready = view.groups.pending.length - waiting;
  return `${ready} ready, ${waiting} waiting on deps (${view.groups.pending.length} pending)`;
}

function summarizeAgedReady(input: ContextPackInput): string {
  const aged = input.agedReady ?? [];
  if (aged.length === 0) return "none";
  const slugs = [...aged]
    .map((task) => task.slug)
    .sort()
    .join(", ");
  return `${aged.length} ready ${aged.length === 1 ? "task" : "tasks"} with no turn in the last segment: ${slugs}`;
}

function summarizePlanCheck(input: ContextPackInput): string {
  const check = input.planCheck;
  const epics = input.epicPlanChecks ?? [];
  if (!check && epics.length === 0) return "none";
  const parts: string[] = [];
  if (check) {
    const detail = check.reason
      ? check.reason
      : `${plural(check.evidence.length, "evidence item", "evidence items")}`;
    parts.push(
      `iteration ${check.iteration}, verdict ${check.verdict} (${detail})`,
    );
  }
  if (epics.length > 0) {
    const reports = epics
      .map((entry) =>
        entry.check
          ? `${entry.epic} iteration ${entry.check.iteration}, verdict ${entry.check.verdict}`
          : `${entry.epic} no report`,
      )
      .join(", ");
    parts.push(`drained epics: ${reports}`);
  }
  return parts.join("; ");
}

function summarizePlanReview(input: ContextPackInput): string {
  const review = input.planReview;
  if (!review) return "none";
  return `iteration ${review.iteration}, ${review.technical.length} technical, ${review.planNotes.length} plan ${review.planNotes.length === 1 ? "note" : "notes"} (${plural(review.reviewers.length, "reviewer", "reviewers")})`;
}

function summarizePreviousWaste(input: ContextPackInput): string {
  const lines = (input.previousWaste ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "none";
  const head = lines[0]!.replace(/^- /, "");
  return lines.length === 1 ? head : `${head} (${lines.length} lines)`;
}

function summarizeAssessment(input: ContextPackInput): string {
  const lines = (input.assessment ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (lines.length === 0) return "none";
  const head = lines[0]!.replace(/^- /, "");
  return lines.length === 1 ? head : `${head} (${lines.length} lines)`;
}

function summarizeSpikeProposals(input: ContextPackInput): string {
  const proposals = input.spikeProposals ?? [];
  return `${plural(proposals.length, "proposal", "proposals")}: ${proposals.map((p) => p.label).join(", ")}`;
}

function summarizeForwarded(input: ContextPackInput): string {
  const owner = input.forwarded.filter((c) => c.calibration === "owner").length;
  const architect = input.forwarded.length - owner;
  return `${input.forwarded.length} forwarded ${input.forwarded.length === 1 ? "concern" : "concerns"} (${owner} owner, ${architect} architect)`;
}

function summarizeInfra(input: ContextPackInput): string {
  const red = input.gates.filter((gate) => gate.status === "red").length;
  const redText = red > 0 ? ` (${red} red)` : "";
  const base = `${input.setup.length} setup ${input.setup.length === 1 ? "command" : "commands"}, ${plural(input.gates.length, "gate", "gates")}${redText}`;
  const orphans = input.cicdOrphanedSkips?.length ?? 0;
  if (orphans === 0) return base;
  return `${base}, ${plural(orphans, "orphaned skip entry", "orphaned skip entries")}`;
}

function summarizeBaseGates(input: ContextPackInput): string {
  const base = input.baseGates;
  if (!base) return "not recorded";
  if (base.repos && base.repos.length > 1) {
    const green = base.repos.filter((repo) => repo.ok).length;
    const red = base.repos.length - green;
    return `${base.repos.length} repos: ${green} base ${green === 1 ? "run" : "runs"} green${red > 0 ? `, ${red} red before any task` : ""}`;
  }
  if (base.ok) return `base ${short(base.commit)}: green`;
  const failing = base.checks.filter((check) => !check.ok).length;
  return `base ${short(base.commit)}: ${failing} pre-existing ${failing === 1 ? "failure" : "failures"}`;
}

function summarizeTestRuntimes(input: ContextPackInput): string {
  const comparison = input.testRuntimes;
  if (!comparison) return "not recorded";
  const over = comparison.suiteWalls.filter((wall) => wall.overBudget);
  const overText =
    over.length === 0
      ? ""
      : `; over budget: ${over.map((wall) => `${wall.suite} (${formatDurationMs(wall.wallMs)})`).join(", ")}`;
  const {
    goalStart,
    current,
    deltaMs,
    deltaPct,
    sharedTestCount,
    sharedGoalStartMs,
    sharedCurrentMs,
    onlyGoalStartCount,
    onlyCurrentCount,
  } = comparison;
  if (!current) {
    return `goal-start ${formatDurationMs(goalStart.totalMs)} across ${pluralTests(goalStart.testCount)}; current not recorded${overText}`;
  }
  if (comparison.noComparison) {
    const base =
      comparison.noComparison.reason === "goal-start-cache-hit"
        ? "no comparison: goal-start is a cache hit, not a real run"
        : "no comparison: goal-start and current ran under different conditions";
    return `${base}${overText}`;
  }
  const pct =
    deltaPct === null
      ? ""
      : `, ${deltaPct >= 0 ? "+" : ""}${deltaPct.toFixed(1)}%`;
  return `total ${formatDurationMs(sharedCurrentMs)} across ${pluralSharedTests(sharedTestCount)} vs goal-start ${formatDurationMs(sharedGoalStartMs)} (${formatDeltaMs(deltaMs ?? 0)}${pct}); ${onlyGoalStartCount} only at goal start, ${onlyCurrentCount} only now${overText}`;
}

function summarizeSteers(input: ContextPackInput): string {
  if (input.steers.length === 0) return "none";
  return `${input.steers.length} pending ${input.steers.length === 1 ? "steer" : "steers"}: ${input.steers.map((steer) => steer.id).join(", ")}`;
}

function summarizeIntentChanges(input: ContextPackInput): string {
  const changes = input.intentChanges ?? [];
  return `${changes.length} intent ${changes.length === 1 ? "change" : "changes"}: ${changes.map((c) => c.steer).join(", ")}`;
}

function summarizeSpikeFindings(input: ContextPackInput): string {
  const findings = [...(input.spikeFindings ?? [])].sort((a, b) =>
    a.slug.localeCompare(b.slug),
  );
  return `${findings.length} spike ${findings.length === 1 ? "finding" : "findings"}: ${findings.map((f) => f.slug).join(", ")}`;
}

/** Collapsed code-map entries plus the scope line, so the saga reminder's target survives the collapse. */
function summarizeCodeMap(input: ContextPackInput, view: ReportView): string {
  const count = input.codeMap?.length ?? 0;
  const entries = `${count} code-map ${count === 1 ? "entry" : "entries"}`;
  if (!input.scope) return entries;
  return `${entries}; ${formatScope(input.scope, view.groups.open.length, input.tasks.length)}`;
}

/** Deterministic one-line summary for collapsed outside-changes section. */
function summarizeOutsideChanges(input: ContextPackInput): string {
  const count = input.outsideChanges?.length ?? 0;
  return plural(count, "outside change", "outside changes");
}

/** Deterministic one-line summary for any pack section when collapsed to a link. */
export function sectionSummary(
  section: PackSection,
  input: ContextPackInput,
  view: ReportView,
  deps: ReadonlyMap<string, readonly string[]>,
): string {
  switch (section) {
    case "paths":
      return summarizePathSection(input);
    case "tasks":
      return summarizeTasks(input, view);
    case "parked":
      return summarizeParked(view);
    case "escalation":
      return summarizeEscalation(input);
    case "pending":
      return summarizePending(input, view, deps);
    case "agedReady":
      return summarizeAgedReady(input);
    case "planCheck":
      return summarizePlanCheck(input);
    case "planReview":
      return summarizePlanReview(input);
    case "previousWaste":
      return summarizePreviousWaste(input);
    case "assessment":
      return summarizeAssessment(input);
    case "spikeProposals":
      return summarizeSpikeProposals(input);
    case "forwarded":
      return summarizeForwarded(input);
    case "debts":
      return input.debts.length === 0
        ? "none open"
        : `${input.debts.length} open ${input.debts.length === 1 ? "debt" : "debts"}`;
    case "outsideChanges":
      return summarizeOutsideChanges(input);
    case "openRecords": {
      const count = input.openRecords?.length ?? 0;
      return count === 0
        ? "none"
        : plural(count, "open record", "open records");
    }
    case "codeMap":
      return summarizeCodeMap(input, view);
    case "infra":
      return summarizeInfra(input);
    case "baseGates":
      return summarizeBaseGates(input);
    case "testRuntimes":
      return summarizeTestRuntimes(input);
    case "steers":
      return summarizeSteers(input);
    case "pmAnswers": {
      const count = input.pmAnswers?.length ?? 0;
      return count === 0
        ? "none"
        : `${count} PM steer ${count === 1 ? "answer" : "answers"}`;
    }
    case "intentChanges":
      return summarizeIntentChanges(input);
    case "spikeFindings":
      return summarizeSpikeFindings(input);
    case "taskFiles":
      return `task files in ${input.tasksDir}`;
  }
}
