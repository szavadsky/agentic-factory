/** One-line deterministic summaries and content checks for pack sections. */

import { artifactSummary } from "../agent/prepared-context.js";
import type { BaseGateState } from "../baseline-types.js";
import { openTask } from "../derive.js";
import type { ReportView } from "../types.js";
import { depWaiting, recordedHash, short } from "./append.js";
import {
  formatDeltaMs,
  formatDurationMs,
  pluralSharedTests,
  pluralTests,
  suiteWallTimingText,
} from "./test-runtime-format.js";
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
  const base = `${plural(open, "open task", "open tasks")} (${breakdown})${epicText}`;
  const notes: string[] = [];
  for (const task of view.tasks) {
    if (!openTask(task)) continue;
    const derived = input.state.tasks[task.slug];
    if (!derived) continue;
    if (derived.onHold) notes.push(`${task.slug} on hold: ${derived.onHold}`);
    if (derived.deferred)
      notes.push(`${task.slug} deferred: ${derived.deferred}`);
  }
  return notes.length > 0 ? `${base}; ${notes.join("; ")}` : base;
}

function summarizeParked(view: ReportView): string {
  const parked = view.groups.parked;
  return `${parked.length} parked ${parked.length === 1 ? "task" : "tasks"}: ${parked.map((t) => t.slug).join(", ")}`;
}

function summarizeEscalation(input: ContextPackInput): string {
  const escalation = input.escalation;
  if (!escalation) return "none";
  const concerns = escalation.concerns
    .map(
      (concern) =>
        `[${concern.kind}] ${concern.text}${concern.evidence ? ` (${concern.evidence})` : ""}`,
    )
    .join("; ");
  return `decide upscope for task ${escalation.slug}: ${escalation.summary}${
    concerns ? `; concerns: ${concerns}` : ""
  }; branch ${escalation.branch} at ${short(escalation.head)}`;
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
  const notRun = (review.notRun ?? []).join("; ");
  const hasFindings =
    review.technical.length > 0 || review.planNotes.length > 0;
  const base = `iteration ${review.iteration}, ${review.technical.length} technical, ${review.planNotes.length} plan ${review.planNotes.length === 1 ? "note" : "notes"} (${plural(review.reviewers.length, "reviewer", "reviewers")}), numbered in that order`;
  if (notRun.length === 0) return base;
  if (!hasFindings) return `iteration ${review.iteration}, ${notRun}`;
  return `${base}; ${notRun}`;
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

function summarizeSpikeProposals(input: ContextPackInput): string {
  const proposals = input.spikeProposals ?? [];
  return `${plural(proposals.length, "proposal", "proposals")}: ${proposals.map((p) => p.label).join(", ")}`;
}

function summarizeForwarded(input: ContextPackInput): string {
  return `${input.forwarded.length} forwarded ${input.forwarded.length === 1 ? "concern" : "concerns"}`;
}

export function summarizeInfra(
  input: Pick<
    ContextPackInput,
    "setup" | "gates" | "cicdConcern" | "cicdCoalesced" | "cicdOrphanedSkips"
  >,
): string {
  const parts: string[] = [];
  const concern = input.cicdConcern;
  if (concern) {
    const state =
      concern.blocking === false
        ? "advisory, dev dispatch continues"
        : "blocks new dev turns";
    const evidence = concern.evidence ? `; evidence ${concern.evidence}` : "";
    const pipeline = concern.pipelineOutcome
      ? `; pipeline ${concern.pipelineOutcome}${concern.pipelineSummary ? `: ${concern.pipelineSummary}` : ""}`
      : "; pipeline not run yet";
    parts.push(
      `open goal-branch CI/CD concern (${concern.kind}, ${state}): ${concern.summary}${evidence}${pipeline}`,
    );
  }
  const coalesced = input.cicdCoalesced?.length ?? 0;
  if (coalesced > 0) {
    parts.push(
      `${plural(coalesced, "coalesced CI/CD repeat", "coalesced CI/CD repeats")}`,
    );
  }
  const orphans = input.cicdOrphanedSkips ?? [];
  if (orphans.length > 0) {
    const repairs = [...new Set(orphans.map((entry) => entry.repairSlug))];
    parts.push(
      `${plural(orphans.length, "orphaned CI/CD skip entry", "orphaned CI/CD skip entries")}; repair ${repairs.join(", ")} re-enables the tests`,
    );
  }
  const marked = [
    ["red", input.gates.filter((g) => g.status === "red")],
    ["flaky", input.gates.filter((g) => g.flaky)],
  ] as const;
  const notes = marked
    .filter(([, gates]) => gates.length > 0)
    .map(([label, gates]) => `${label}: ${gates.map((g) => g.id).join(", ")}`);
  parts.push(
    `${plural(input.setup.length, "setup command", "setup commands")}, ${plural(input.gates.length, "gate", "gates")}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`,
  );
  return parts.join("; ");
}

function summarizeBaseStatus(base: BaseGateState): string {
  if (base.repos && base.repos.length > 1) {
    const green = base.repos.filter((repo) => repo.ok).length;
    const red = base.repos.length - green;
    return `${base.repos.length} repos: ${green} base ${green === 1 ? "run" : "runs"} green${red > 0 ? `, ${red} red before any task` : ""}`;
  }
  if (base.ok) return `base ${short(base.commit)}: green`;
  const failing = base.checks.filter((check) => !check.ok).length;
  return `base ${short(base.commit)}: ${failing} pre-existing ${failing === 1 ? "failure" : "failures"}`;
}

function summarizeBaseGates(input: ContextPackInput): string {
  const base = input.baseGates;
  if (!base) return "not recorded";
  const status = summarizeBaseStatus(base);
  if (!base.unrun) return status;
  return `${status}; not run: ${base.unrun.map((gate) => gate.name).join(", ")}`;
}

function summarizeTestRuntimes(input: ContextPackInput): string {
  const comparison = input.testRuntimes;
  if (!comparison) return "not recorded";
  const over = comparison.suiteWalls.filter((wall) => wall.overBudget);
  const overText =
    over.length === 0
      ? ""
      : `; over budget: ${over.map((wall) => `${wall.suite} (${suiteWallTimingText(wall)})`).join(", ")}`;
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
  const parts = changes.map((c) =>
    c.diff !== undefined
      ? `${c.steer} carried (${c.record})`
      : `${c.steer} not carried: ${c.failure ?? "no outcome recorded"}; the steer still needs the architect`,
  );
  return `${changes.length} intent ${changes.length === 1 ? "change" : "changes"}: ${parts.join("; ")}`;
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
  return `${entries}; ${formatScope(input.scope, view.groups.open.length)}`;
}

/** Decision kinds in the order concern-history summaries report them. */
const CONCERN_DECISION_ORDER = [
  "addressed",
  "dismissed",
  "task",
  "follow-up",
  "architect",
  "duplicate",
  "tech-lead",
];

function summarizeConcernHistory(input: ContextPackInput): string {
  const decided = input.concernHistory?.decided ?? [];
  if (decided.length === 0) return "none decided since the last plan";
  const counts = new Map<string, number>();
  for (const entry of decided)
    counts.set(entry.decision, (counts.get(entry.decision) ?? 0) + 1);
  const ordered = (CONCERN_DECISION_ORDER as readonly string[]).filter((kind) =>
    counts.has(kind),
  );
  const rest = [...counts.keys()]
    .filter(
      (kind) => !(CONCERN_DECISION_ORDER as readonly string[]).includes(kind),
    )
    .sort();
  const parts = [...ordered, ...rest].map(
    (kind) => `${counts.get(kind)} ${kind}`,
  );
  return `${decided.length} ${decided.length === 1 ? "concern" : "concerns"} decided since the last plan: ${parts.join(", ")}`;
}

/** Whether a section has content to render at all. */
export function sectionHasContent(
  section: PackSection,
  input: ContextPackInput,
  view: ReportView,
): boolean {
  switch (section) {
    case "paths":
    case "tasks":
    case "debts":
    case "openRecords":
    case "infra":
    case "baseGates":
    case "steers":
    case "pmAnswers":
    case "taskFiles":
      return true;
    case "parked":
      return view.groups.parked.length > 0;
    case "escalation":
      return input.escalation !== undefined;
    case "pending":
      return view.groups.pending.length > 0;
    case "agedReady":
      return input.agedReady !== undefined;
    case "planCheck":
      return (
        input.planCheck !== undefined || (input.epicPlanChecks?.length ?? 0) > 0
      );
    case "planReview":
      return input.planReview !== undefined;
    case "previousWaste":
      return Boolean(input.previousWaste);
    case "assessment":
      return Boolean(input.assessment?.trim());
    case "spikeProposals":
      return (input.spikeProposals?.length ?? 0) > 0;
    case "forwarded":
      return input.forwarded.length > 0;
    case "codeMap":
      return (input.codeMap?.length ?? 0) > 0;
    case "testRuntimes":
      return input.testRuntimes !== undefined;
    case "intentChanges":
      return (input.intentChanges?.length ?? 0) > 0;
    case "spikeFindings":
      return (input.spikeFindings?.length ?? 0) > 0;
    case "concernHistory":
      return (
        input.concernHistory !== undefined ||
        input.concernHistoryPath !== undefined
      );
  }
}

/** Deterministic one-line summary for any pack section. */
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
      return artifactSummary(input.assessment);
    case "spikeProposals":
      return summarizeSpikeProposals(input);
    case "forwarded":
      return summarizeForwarded(input);
    case "debts":
      return input.debts.length === 0
        ? "none open"
        : `${input.debts.length} open ${input.debts.length === 1 ? "debt" : "debts"}: ${input.debts.map((debt) => debt.id ?? debt.text).join(", ")}`;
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
    case "concernHistory":
      return summarizeConcernHistory(input);
    case "taskFiles":
      return `task files in ${input.tasksDir}`;
  }
}
