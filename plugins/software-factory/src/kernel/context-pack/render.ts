/** Pack paths and the two renderers. */

import type { CheckResult } from "../../core/checks/types.js";
import type { BaseGateState, RepoBaseGateState } from "../baseline-types.js";
import { makeCause } from "../cause.js";
import { openTask } from "../derive.js";
import type { PromptLibrary } from "../prompts.js";
import { builtinPrompts } from "../prompts.js";
import { reportView } from "../report-view.js";
import { spikeReportPath } from "../spike-report-ref.js";
import type {
  TestRuntimeComparison,
  TestRuntimeRun,
} from "../test-runtimes-types.js";
import type { ReportView, TaskFile } from "../types.js";
import {
  appendAgedReady,
  appendAssessment,
  appendBaseGates,
  appendCodeMap,
  appendDebts,
  appendForwarded,
  appendInfra,
  appendOpenRecords,
  appendPaths,
  appendPlanReview,
  appendSection,
  appendSpikeProposals,
  appendTaskStatus,
  appendWaste,
  depWaiting,
  parkedLines,
  pendingLines,
  SECTION_HEADINGS,
  sectionHeading,
} from "./append.js";
import {
  appendIntentChanges,
  appendPmAnswers,
  appendSpikeFindings,
  appendSteers,
  appendTaskFiles,
} from "./append-lists.js";
import { appendTestRuntimes } from "./append-test-runtimes.js";
import {
  assembleBoundedPack,
  autoFullInfra,
  boundedSections,
  boundForwarded,
  cappedSummary,
  forwardedBlock,
} from "./bounds.js";
import { appendEscalation } from "./escalation.js";
import { heldByConcern } from "./misc.js";
import { appendPlanCheck } from "./plan-check.js";
import { PACK_SECTIONS } from "./sections.js";
import { sectionSummary } from "./summaries.js";
import type { ContextPackInput, PackSection } from "./types.js";

/** Goal-relative path the boundary renders an iteration's pack to. */
export function contextPackRelPath(iteration: number): string {
  return `iterations/${iteration}/context-pack.md`;
}

/** Goal-relative path the script writes an iteration's full derived status to. */
export function contextDataRelPath(iteration: number): string {
  return `iterations/${iteration}/context-data.json`;
}

/** Goal-relative path an iteration's guaranteed summary is written to. */
export function summaryRelPath(iteration: number): string {
  return `iterations/${iteration}/summary.md`;
}

/** Goal-relative path an iteration's assessment is written to. */
export function assessmentRelPath(iteration: number): string {
  return `iterations/${iteration}/assessment.md`;
}

/** Goal-relative path one subarchitect's iteration status summary is written to. */
export function epicSummaryRelPath(iteration: number, epic: string): string {
  return `iterations/${iteration}/epics/${epic}/summary.md`;
}

/** Goal-relative path one subarchitect's iteration pack is written to. */
export function epicContextPackRelPath(
  iteration: number,
  epic: string,
): string {
  return `iterations/${iteration}/epics/${epic}/context-pack.md`;
}

/** Goal-relative path one subarchitect's iteration context data is written to. */
export function epicContextDataRelPath(
  iteration: number,
  epic: string,
): string {
  return `iterations/${iteration}/epics/${epic}/context-data.json`;
}

export { PACK_SECTION_SUMMARY_MAX } from "./bounds.js";

/** One section's whole body, exactly as a full-section render prints it. */
function fullSection(
  section: PackSection,
  input: ContextPackInput,
  view: ReportView,
  deps: ReadonlyMap<string, readonly string[]>,
  prompts: PromptLibrary,
): string[] {
  const lines: string[] = [];
  switch (section) {
    case "paths":
      appendPaths(lines, input);
      break;
    case "tasks":
      appendTaskStatus(lines, input, view.tasks, deps);
      break;
    case "parked":
      appendSection(
        lines,
        sectionHeading("parked", prompts),
        parkedLines(view.groups.parked),
      );
      break;
    case "escalation":
      appendEscalation(lines, input);
      break;
    case "pending":
      appendSection(
        lines,
        SECTION_HEADINGS.pending,
        pendingLines(input.state, view.groups.pending, deps),
      );
      break;
    case "agedReady":
      appendAgedReady(lines, input);
      break;
    case "planCheck":
      appendPlanCheck(lines, input);
      break;
    case "planReview":
      appendPlanReview(lines, input, prompts);
      break;
    case "previousWaste":
      appendWaste(lines, input);
      break;
    case "assessment":
      appendAssessment(lines, input);
      break;
    case "spikeProposals":
      appendSpikeProposals(lines, input, prompts);
      break;
    case "forwarded":
      appendForwarded(lines, input);
      break;
    case "debts":
      appendDebts(lines, input, prompts);
      break;
    case "openRecords":
      appendOpenRecords(lines, input);
      break;
    case "codeMap":
      appendCodeMap(lines, input, view, prompts);
      break;
    case "infra":
      appendInfra(lines, input);
      break;
    case "baseGates":
      appendBaseGates(lines, input);
      break;
    case "testRuntimes":
      appendTestRuntimes(lines, input);
      break;
    case "steers":
      appendSteers(lines, input);
      break;
    case "pmAnswers":
      appendPmAnswers(lines, input);
      break;
    case "intentChanges":
      appendIntentChanges(lines, input);
      break;
    case "spikeFindings":
      appendSpikeFindings(lines, input);
      break;
    case "taskFiles":
      appendTaskFiles(lines, input);
      break;
  }
  return lines;
}

function compactPackSection(
  section: PackSection,
  dataPath: string,
  input: ContextPackInput,
  view: ReportView,
  deps: ReadonlyMap<string, readonly string[]>,
  prompts: PromptLibrary,
): string[] {
  const lines = [
    "",
    sectionHeading(section, prompts),
    `- ${cappedSummary(sectionSummary(section, input, view, deps))}`,
  ];
  if (section === "assessment" && input.assessmentPath) {
    lines.push(`- assessment: ${input.assessmentPath}`);
  } else {
    lines.push(`- full: ${dataPath} (#${section})`);
  }
  return lines;
}

/**
 * Deterministic index, never pasted content (KERNEL0 §5): status, hashes,
 * rounds, infra commands and paths the architect can drill into.
 */
export function renderContextPack(
  input: ContextPackInput,
  prompts: PromptLibrary = builtinPrompts(),
  onCarried?: (ids: string[]) => void,
): string {
  const view = packView(input);
  const deps = taskDeps(input.tasks);
  const epicScope = input.epic ? `, epic \`${input.epic}\`` : "";
  const header = `# Context pack — goal ${input.goal}${epicScope}, iteration ${input.iteration}`;
  const requested = new Set<string>(input.fullSections ?? []);
  const forwarded = boundForwarded(
    input.forwarded,
    heldByConcern(input.forwarded, input.holds ?? []),
    {
      heading: sectionHeading("forwarded", prompts),
      summary: cappedSummary(sectionSummary("forwarded", input, view, deps)),
      dataPath: input.dataPath,
      wantsFull: requested.has("forwarded"),
    },
  );
  const forwardedSection = forwardedBlock(input.forwarded.length, forwarded);
  const prebuilt = new Map<
    string,
    Parameters<typeof assembleBoundedPack>[1][number]
  >();
  if (forwardedSection) prebuilt.set("forwarded", forwardedSection);
  const blocks = boundedSections({
    sections: PACK_SECTIONS,
    requested,
    dataPath: input.dataPath,
    prebuilt,
    requiredKeys: ["escalation", "infra"],
    autoFull: (section) => autoFullInfra(section, input),
    full: (section) => fullSection(section, input, view, deps, prompts),
    compact: (section, dataPath) =>
      compactPackSection(section, dataPath, input, view, deps, prompts),
  });
  const { text, fullSelected } = assembleBoundedPack(header, blocks);
  const carried =
    fullSelected.has("forwarded") || !forwarded.preview
      ? forwarded.allIds
      : forwarded.previewIds;
  onCarried?.(carried);
  return text;
}

/** The one view the pack's markdown and its data both read. */
function packView(input: ContextPackInput): ReportView {
  return reportView({
    state: input.state,
    tasks: input.tasks,
    slugs: input.tasks.map((task) => task.slug),
    ...(input.running ? { running: input.running } : {}),
  });
}

/** Task deps by slug: the row carries the status, the file carries what it waits on. */
function taskDeps(tasks: readonly TaskFile[]): Map<string, readonly string[]> {
  return new Map(tasks.map((task) => [task.slug, task.deps]));
}

/** Steers with the hold that blocks them, when one does. */
function contextSteers(input: ContextPackInput) {
  const heldBySteer = new Map(
    (input.holds ?? []).map((hold) => [hold.steer, hold]),
  );
  return input.steers.map((steer) => {
    const hold = heldBySteer.get(steer.id);
    return {
      id: steer.id,
      path: steer.relPath,
      urgent: steer.urgent,
      holds: hold ? (hold.goal ? "goal" : [...hold.slugs].sort()) : [],
    };
  });
}

/** The document's path block; an absent optional path stays null. */
function contextPaths(input: ContextPackInput) {
  return {
    intent: input.intentPath,
    plan: input.planPath,
    checkout: input.checkout,
    integrationBranch: input.integrationBranch,
    headHash: input.headHash,
    goalStartHash: input.goalStartHash ?? null,
    lastIterationHash: input.lastIterationHash ?? null,
    tasks: input.tasksDir,
    previousSummary: input.previousSummary ?? null,
    previousWaste: input.previousWaste ?? null,
    previousDigest: input.digestPath ?? null,
    runConfig: input.runConfigPath ?? null,
  };
}

/** One check's verdict only; its output and details stay in the record. */
function contextCheckVerdict(check: CheckResult) {
  return {
    name: check.name,
    ok: check.ok,
    summary: check.summary,
    ...(check.advisory ? { advisory: true } : {}),
    ...(check.skipped ? { skipped: true } : {}),
    ...(check.attribution ? { attribution: check.attribution } : {}),
  };
}

/** Base-gate verdicts with the record pointer; the record keeps the full output. */
function contextBaseGates(base: BaseGateState | undefined) {
  if (!base) return null;
  const repoBase = (repo: RepoBaseGateState) => ({
    repo: repo.repo,
    commit: repo.commit,
    ok: repo.ok,
    record: repo.record ?? null,
    checks: repo.checks.map(contextCheckVerdict),
  });
  return {
    commit: base.commit,
    ok: base.ok,
    record: base.record ?? null,
    checks: base.checks.map(contextCheckVerdict),
    ...(base.repos ? { repos: base.repos.map(repoBase) } : {}),
    ...(base.unrun ? { unrun: base.unrun } : {}),
  };
}

/** One compared run at suite level; its per-test map stays in its record. */
function contextRuntimeRun(run: TestRuntimeRun) {
  return {
    seq: run.seq,
    iteration: run.iteration,
    step: run.step,
    record: run.record,
    ...(run.joinedRecord ? { joinedRecord: run.joinedRecord } : {}),
    totalMs: run.totalMs,
    testCount: run.testCount,
    conditions: run.conditions,
  };
}

/** The comparison at suite level: totals, counts, delta and suite walls only. */
function contextTestRuntimes(comparison: TestRuntimeComparison | undefined) {
  if (!comparison) return null;
  return {
    goalStart: contextRuntimeRun(comparison.goalStart),
    current: comparison.current ? contextRuntimeRun(comparison.current) : null,
    ...(comparison.noComparison
      ? { noComparison: comparison.noComparison }
      : {}),
    sharedTestCount: comparison.sharedTestCount,
    sharedGoalStartMs: comparison.sharedGoalStartMs,
    sharedCurrentMs: comparison.sharedCurrentMs,
    onlyGoalStartCount: comparison.onlyGoalStartCount,
    onlyCurrentCount: comparison.onlyCurrentCount,
    deltaMs: comparison.deltaMs,
    deltaPct: comparison.deltaPct,
    suiteWalls: comparison.suiteWalls,
  };
}

/** The assessment in status data: its path and summary, never the report body. */
function assessmentData(
  input: ContextPackInput,
  view: ReportView,
  deps: ReadonlyMap<string, readonly string[]>,
): { path: string | null; summary: string } | null {
  if (!input.assessment) return null;
  return {
    path: input.assessmentPath ?? null,
    summary: sectionSummary("assessment", input, view, deps),
  };
}

/**
 * The derived state behind the pack as JSON: open items plus pointers, with no
 * cap. Closed history stays in records and the archive. The pack preparer reads
 * it and returns the sections to paste in full; every collapsed section's
 * pointer names this file and its section. Gate checks carry verdicts with the
 * record pointer (full output stays in the record), and test runtimes carry
 * suite-level totals, counts, delta and suite walls only (per-test maps and
 * rows stay in the compared runs' records).
 */
export function renderContextData(input: ContextPackInput): string {
  const view = packView(input);
  const openSlugs = new Set(
    view.tasks.filter((task) => openTask(task)).map((task) => task.slug),
  );
  const deps = taskDeps(input.tasks);
  const steers = contextSteers(input);
  const data = {
    goal: input.goal,
    iteration: input.iteration,
    epic: input.epic ?? null,
    paths: contextPaths(input),
    tasks: view.tasks
      .filter((task) => openSlugs.has(task.slug))
      .map((task) => ({
        slug: task.slug,
        title: task.title,
        status: task.status,
        kind: task.kind,
        round: task.round,
        turns: task.turns,
        deps: deps.get(task.slug) ?? [],
        commit: task.commit ?? null,
        cause: task.cause ?? null,
      })),
    epics: Object.fromEntries(
      Object.entries(input.state.epics).map(([name, epic]) => [
        name,
        {
          ...epic,
          tasks: epic.tasks.filter((slug) => openSlugs.has(slug)),
        },
      ]),
    ),
    epicSummaries: input.epicSummaries ?? [],
    parked: view.groups.parked.map((task) => ({
      slug: task.slug,
      cause: task.cause ?? makeCause("unknown", "no recorded cause"),
    })),
    escalation: input.escalation ?? null,
    pending: view.groups.pending.map((task) => ({
      slug: task.slug,
      waitsOn: (deps.get(task.slug) ?? []).filter((dep) =>
        depWaiting(input.state.tasks, dep),
      ),
    })),
    agedReady: input.agedReady ?? null,
    planCheck: input.planCheck ?? null,
    epicPlanChecks: input.epicPlanChecks ?? [],
    planReview: input.planReview ?? null,
    previousWaste: input.previousWaste ?? null,
    assessment: assessmentData(input, view, deps),
    spikeProposals: input.spikeProposals ?? [],
    forwarded: input.forwarded,
    debts: input.debts,
    openRecords: input.openRecords ?? [],
    codeMap: input.codeMap ?? [],
    scope: input.scope ?? null,
    infra: {
      setup: input.setup,
      gates: input.gates,
      ...(input.cicdConcern ? { cicdConcern: input.cicdConcern } : {}),
      ...(input.cicdCoalesced && input.cicdCoalesced.length > 0
        ? { cicdCoalesced: input.cicdCoalesced }
        : {}),
      ...(input.cicdOrphanedSkips
        ? { cicdOrphanedSkips: input.cicdOrphanedSkips }
        : {}),
    },
    baseGates: contextBaseGates(input.baseGates),
    testRuntimes: contextTestRuntimes(input.testRuntimes),
    steers,
    pmAnswers: input.pmAnswers ?? [],
    intentChanges: input.intentChanges ?? [],
    spikeFindings: [...(input.spikeFindings ?? [])]
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((finding) => ({
        slug: finding.slug,
        path: spikeReportPath(finding.slug),
        report: finding.report ?? null,
        reportRepo: finding.reportRepo ?? null,
        reportResolved: finding.reportResolved ?? false,
        bytes: Buffer.byteLength(finding.finding, "utf8"),
      })),
    taskFiles: [...input.tasks]
      .filter((task) => openSlugs.has(task.slug))
      .sort((a, b) => a.slug.localeCompare(b.slug))
      .map((task) => ({
        slug: task.slug,
        path: `${input.tasksDir}/${task.slug}.md`,
      })),
  };
  return `${JSON.stringify(data, null, 2)}\n`;
}
