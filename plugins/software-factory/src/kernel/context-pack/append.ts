/** One appender per pack section. */

import { formatCause } from "../cause.js";
import { openEpicTask } from "../derive.js";
import type { OpenDebt } from "../derive.js";
import { renderInfraSection } from "../infra.js";
import type { WasteSpikeProposal } from "../metrics/types.js";
import type { ReportTask, State } from "../types.js";
import { formatPlanFinding, numberedPlanFindings } from "./plan-findings.js";
import type {
  ContextPackInput,
  ForwardedConcern,
  PackSection,
} from "./types.js";
import type { PromptLibrary } from "../prompts.js";

/** The headings a full section and its collapsed link share, so only the body differs. */
export const SECTION_HEADINGS = {
  paths: "## Paths",
  tasks: "## Task status",
  pending: "## Pending",
  agedReady: "## Ready, no turn in the last segment",
  planCheck: "## Plan check (the evidence that summoned the architect)",
  previousWaste: "## Waste (previous iteration summary)",
  assessment: "## Previous-run assessment",
  spikeProposals:
    "## Spike proposals (recurring waste at the configured threshold)",
  forwarded: "## Forwarded concerns (architect/owner)",
  openRecords: "## Open records (started, no end)",
  infra: "## Infra",
  baseGates: "## Base gates",
  testRuntimes: "## Test runtimes (current vs goal start)",
  steers: "## Pending steers",
  pmAnswers: "## PM steer answers",
  intentChanges:
    "## Intent changes (carried by the intent agent; the plan follows the diff)",
  spikeFindings: "## Spike findings",
  taskFiles: "## Task files",
} as const satisfies Record<
  Exclude<PackSection, "planReview" | "codeMap" | "parked" | "debts">,
  string
>;

/** The heading for every pack section; instruction-bearing ones render from prompts. */
export function sectionHeading(
  section: PackSection,
  prompts: PromptLibrary,
): string {
  switch (section) {
    case "planReview":
      return prompts.render("pack-plan-review", {}).trimEnd();
    case "codeMap":
      return prompts.render("pack-code-map", {}).trimEnd();
    case "parked":
      return prompts.render("pack-parked-by-cause", {}).trimEnd();
    case "debts":
      return prompts.render("pack-debt-register", {}).trimEnd();
    default:
      return SECTION_HEADINGS[section];
  }
}

export function short(hash: string | undefined): string {
  return hash ? hash.slice(0, 10) : "-";
}

/** Short hash, or "not recorded" when the pack input has no hash. */
export function recordedHash(hash: string | undefined): string {
  return hash ? short(hash) : "not recorded";
}

export function appendPaths(lines: string[], input: ContextPackInput): void {
  lines.push(
    "",
    SECTION_HEADINGS.paths,
    `- intent: ${input.intentPath}`,
    `- plan (architect edits this): ${input.planPath}`,
    `- goal checkout: ${input.checkout} (branch ${input.integrationBranch} at ${short(input.headHash)})`,
    `- hashes: goal-start ${recordedHash(input.goalStartHash)}, last iteration ${recordedHash(input.lastIterationHash)}, head ${short(input.headHash)}`,
    `- previous iteration summary: ${input.previousSummary ?? "none"}`,
    `- previous-launch digest: ${input.digestPath ?? "none"}`,
    `- run config: ${input.runConfigPath ?? "none"}`,
  );
}

function formatForwarded(
  concern: ForwardedConcern,
  held: readonly string[],
): string {
  const repeats =
    concern.occurrences && concern.occurrences > 1
      ? ` x${concern.occurrences}`
      : "";
  const holds =
    held.length > 0 ? ` · holds ${[...held].sort().join(", ")}` : "";
  return `- [${concern.calibration}/${concern.kind}]${repeats} ${concern.text}${
    concern.evidence ? ` (${concern.evidence})` : ""
  }${holds} — ${concern.source}`;
}

/** One register line: the id the architect closes, then what the debt is and where it came from. */
function formatDebt(debt: OpenDebt): string {
  const id = debt.id ? `${debt.id} ` : "";
  return `- ${id}[${debt.calibration}] ${debt.text}${
    debt.evidence ? ` (${debt.evidence})` : ""
  } — ${debt.source}`;
}

/** Appends a titled section when it has entries; empty sections disappear. */
export function appendSection(
  lines: string[],
  title: string,
  entries: string[],
): void {
  if (entries.length === 0) return;
  lines.push("", title, ...entries);
}

/** The top pack's link and one-line rollup for one epic, as a line suffix. */
function epicSummarySuffix(name: string, input: ContextPackInput): string {
  if (input.epic !== undefined) return "";
  const summary = input.epicSummaries?.find((ref) => ref.epic === name);
  if (!summary) return "";
  const rollup = summary.rollup ? ` — ${summary.rollup}` : "";
  return `${rollup} — ${summary.path}`;
}

/** One epic's rollup line. */
function epicStatusLine(name: string, input: ContextPackInput): string {
  const epic = input.state.epics[name]!;
  const open = epic.tasks.filter((slug) =>
    openEpicTask(input.state.tasks[slug]),
  ).length;
  const total = epic.tasks.length;
  return `- \`${name}\`: ${epic.done ? "done" : "open"} — subarchitect ${epic.decision ?? "no turn"}; ${open} of ${total} ${total === 1 ? "task" : "tasks"} open${epicSummarySuffix(name, input)}`;
}

/** The status table and the epic rollup. */
export function appendTaskStatus(
  lines: string[],
  input: ContextPackInput,
  rows: readonly ReportTask[],
  deps: ReadonlyMap<string, readonly string[]>,
): void {
  lines.push(
    "",
    SECTION_HEADINGS.tasks,
    "| slug | status | kind | round | turns | deps | commit |",
    "|---|---|---|---|---|---|---|",
  );
  for (const row of rows)
    lines.push(
      `| ${row.slug} | ${row.status} | ${row.kind} | ${row.round} | ${row.turns} | ${(deps.get(row.slug) ?? []).join(",") || "-"} | ${short(row.commit)} |`,
    );
  if (rows.length === 0) lines.push("| (none yet) | | | | | | |");
  const epicNames = Object.keys(input.state.epics)
    .filter((name) => input.epic === undefined || name === input.epic)
    .sort();
  if (epicNames.length === 0) return;
  lines.push("", input.epic ? "## Epic" : "## Epics");
  for (const name of epicNames) lines.push(epicStatusLine(name, input));
}

/** Parked tasks with their terminal cause. */
export function parkedLines(parked: readonly ReportTask[]): string[] {
  return parked.map(
    (task) =>
      `- ${task.slug}: ${task.cause ? formatCause(task.cause) : "no recorded cause"}`,
  );
}

/** Pending/ready tasks and the deps each still waits on. */
export function pendingLines(
  state: State,
  pending: readonly ReportTask[],
  deps: ReadonlyMap<string, readonly string[]>,
): string[] {
  return pending.map((task) => {
    const waiting = (deps.get(task.slug) ?? []).filter((dep) => {
      const status = state.tasks[dep]?.status;
      return status !== "merged" && status !== "finished";
    });
    return `- ${task.slug}: ${waiting.length > 0 ? `waits on ${waiting.join(", ")}` : "ready"}`;
  });
}

/** Ready tasks with no turn in the last segment and why they sat. */
export function appendAgedReady(
  lines: string[],
  input: ContextPackInput,
): void {
  if (input.agedReady === undefined) return;
  lines.push("", SECTION_HEADINGS.agedReady);
  if (input.agedReady.length === 0) {
    lines.push("- none");
    return;
  }
  for (const task of [...input.agedReady].sort((a, b) =>
    a.slug.localeCompare(b.slug),
  )) {
    lines.push(
      `- ${task.slug}: ${
        task.causes.length > 0
          ? task.causes.join("; ")
          : "no blocking cause recorded"
      }`,
    );
  }
}

export function appendPlanCheck(
  lines: string[],
  input: ContextPackInput,
): void {
  const check = input.planCheck;
  if (!check) return;
  lines.push(
    "",
    SECTION_HEADINGS.planCheck,
    `- iteration ${check.iteration}, verdict ${check.verdict}`,
  );
  if (check.reason) {
    lines.push(`- checker did not run: ${check.reason}`);
    return;
  }
  if (check.evidence.length === 0) {
    lines.push("- no evidence recorded");
    return;
  }
  for (const entry of check.evidence) {
    lines.push(`- ${entry.item} (${entry.status}): ${entry.evidence}`);
  }
}

export function appendPlanReview(
  lines: string[],
  input: ContextPackInput,
  prompts: PromptLibrary,
): void {
  const review = input.planReview;
  if (!review) return;
  lines.push(
    "",
    sectionHeading("planReview", prompts),
    `- iteration ${review.iteration}, reviewers ${review.reviewers
      .map((alias) => `\`${alias}\``)
      .join(", ")}`,
    "- findings are numbered technical first, then plan notes",
    ...numberedPlanFindings(review).map(formatPlanFinding),
  );
}

export function appendWaste(lines: string[], input: ContextPackInput): void {
  if (!input.previousWaste) return;
  lines.push(
    "",
    SECTION_HEADINGS.previousWaste,
    ...input.previousWaste.split("\n"),
  );
}

export function appendAssessment(
  lines: string[],
  input: ContextPackInput,
): void {
  const assessment = input.assessment?.trim();
  if (!assessment) return;
  lines.push("", SECTION_HEADINGS.assessment);
  if (input.assessmentPath) lines.push(`- assessment: ${input.assessmentPath}`);
  const body = assessment.replace(/^#\s+[^\n]*\n+/, "");
  lines.push(...body.split("\n"));
}

/** The cause's wasted turns, named by the iteration that carried each. */
function proposalWasteText(proposal: {
  count: number;
  iterations: readonly number[];
}): string {
  const places =
    proposal.iterations.length === 1
      ? `iteration ${proposal.iterations[0]}`
      : `iterations ${proposal.iterations.join(", ")}`;
  return `${proposal.count} wasted turn${proposal.count === 1 ? "" : "s"} in ${places}`;
}

/** The full section naming recurring waste at the configured threshold. */
function spikeProposalsSection(
  proposals: readonly WasteSpikeProposal[],
  prompts: PromptLibrary,
): string {
  const lines = [
    SECTION_HEADINGS.spikeProposals,
    prompts.render("pack-spike-proposals", {}).trimEnd(),
  ];
  for (const proposal of proposals) {
    lines.push(
      `- ${proposal.label}: ${proposalWasteText(proposal)} (threshold ${proposal.threshold})`,
    );
  }
  return lines.join("\n");
}

/** Recurring waste: one proposal line per cause at or above the configured threshold. */
export function appendSpikeProposals(
  lines: string[],
  input: ContextPackInput,
  prompts: PromptLibrary,
): void {
  const proposals = input.spikeProposals ?? [];
  if (proposals.length === 0) return;
  lines.push("", spikeProposalsSection(proposals, prompts));
}
/**
 * The forwarded concerns. A concern the wave-end PM marked blocking carries
 * the tasks its hold withholds; one it passed on renders unchanged.
 */
export function appendForwarded(
  lines: string[],
  input: ContextPackInput,
): void {
  if (input.forwarded.length === 0) return;
  const heldBy = new Map(
    (input.holds ?? [])
      .filter((hold) => hold.slugs.length > 0)
      .map((hold) => [hold.steer, hold.slugs]),
  );
  lines.push("", SECTION_HEADINGS.forwarded);
  for (const concern of input.forwarded) {
    lines.push(formatForwarded(concern, heldBy.get(concern.id) ?? []));
  }
}

export function appendDebts(
  lines: string[],
  input: ContextPackInput,
  prompts: PromptLibrary,
): void {
  lines.push("", sectionHeading("debts", prompts));
  if (input.debts.length === 0) {
    lines.push("- none open");
    return;
  }
  for (const debt of input.debts) lines.push(formatDebt(debt));
}

export function appendOpenRecords(
  lines: string[],
  input: ContextPackInput,
): void {
  lines.push("", SECTION_HEADINGS.openRecords);
  if (!input.openRecords || input.openRecords.length === 0) {
    lines.push("- none");
    return;
  }
  for (const record of input.openRecords) lines.push(`- ${record}`);
}

export function appendCodeMap(
  lines: string[],
  input: ContextPackInput,
  prompts: PromptLibrary,
): void {
  if (!input.codeMap || input.codeMap.length === 0) return;
  lines.push("", sectionHeading("codeMap", prompts));
  lines.push(...input.codeMap.map((entry) => `- ${entry}`));
}

export function appendInfra(lines: string[], input: ContextPackInput): void {
  lines.push("", ...renderInfraSection(input.setup, input.gates).split("\n"));
  if (!input.cicdConcern) return;
  const c = input.cicdConcern;
  lines.push(
    "",
    "### Open goal-branch CI/CD concern",
    `- task: \`${c.slug}\` (step \`${c.step}\`, record #${c.concernSeq})`,
    `- kind: \`${c.kind}\``,
    `- summary: ${c.summary}`,
  );
  if (c.evidence) lines.push(`- evidence: ${c.evidence}`);
  if (c.pipelineOutcome) {
    lines.push(
      `- dev-pipeline outcome: \`${c.pipelineOutcome}\` — ${c.pipelineSummary ?? ""}`,
    );
  }
  lines.push(
    "- resolution: address the CI/CD architecture/design issue; ending the architect turn with decision `continue` or `done` resolves it unless `resolveCicdConcern: false` is set",
  );
}

const TEST_RUNTIME_ROW_CAP = 20;

export function formatDurationMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

export function formatDeltaMs(deltaMs: number): string {
  if (deltaMs > 0) return `+${formatDurationMs(deltaMs)}`;
  if (deltaMs < 0) return `-${formatDurationMs(-deltaMs)}`;
  return "0ms";
}

export function pluralTests(count: number): string {
  return `${count} ${count === 1 ? "test" : "tests"}`;
}

export function pluralSharedTests(count: number): string {
  return `${count} ${count === 1 ? "shared test" : "shared tests"}`;
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

export function appendTestRuntimes(
  lines: string[],
  input: ContextPackInput,
): void {
  const comparison = input.testRuntimes;
  if (!comparison) return;
  lines.push("", SECTION_HEADINGS.testRuntimes);
  const { goalStart, current, deltaMs, deltaPct, rows } = comparison;
  if (!current) {
    lines.push(
      `- goal-start: ${formatDurationMs(goalStart.totalMs)} across ${pluralTests(goalStart.testCount)} (${goalStart.step})`,
      "- current: not recorded",
    );
    return;
  }
  const pct =
    deltaPct === null
      ? ""
      : `, ${deltaPct >= 0 ? "+" : ""}${deltaPct.toFixed(1)}%`;
  lines.push(
    `- total: ${formatDurationMs(comparison.sharedCurrentMs)} across ${pluralSharedTests(comparison.sharedTestCount)} vs goal-start ${formatDurationMs(comparison.sharedGoalStartMs)} (${formatDeltaMs(deltaMs ?? 0)}${pct}); ${comparison.onlyGoalStartCount} only at goal start, ${comparison.onlyCurrentCount} only now`,
    "| test | current | goal-start | delta |",
    "|---|---|---|---|",
  );
  for (const row of rows.slice(0, TEST_RUNTIME_ROW_CAP)) {
    const cur = row.currentMs !== null ? formatDurationMs(row.currentMs) : "-";
    const base =
      row.goalStartMs !== null ? formatDurationMs(row.goalStartMs) : "-";
    const delta =
      row.currentMs === null
        ? "removed"
        : row.goalStartMs === null
          ? "new"
          : formatDeltaMs(row.deltaMs ?? 0);
    lines.push(
      `| ${escapeTableCell(row.name)} | ${cur} | ${base} | ${delta} |`,
    );
  }
  if (rows.length > TEST_RUNTIME_ROW_CAP) {
    lines.push(
      `- ... +${rows.length - TEST_RUNTIME_ROW_CAP} more tests (full list in context-data.json)`,
    );
  }
}

export function appendBaseGates(
  lines: string[],
  input: ContextPackInput,
): void {
  lines.push("", SECTION_HEADINGS.baseGates);
  const base = input.baseGates;
  if (!base) {
    lines.push("- not recorded");
    return;
  }
  if (base.repos && base.repos.length > 1) {
    for (const repo of base.repos) {
      const label = repo.repo || "manifest";
      if (repo.ok) {
        lines.push(`- repo ${label}: base ${short(repo.commit)}: green`);
        continue;
      }
      lines.push(
        `- repo ${label}: base ${short(repo.commit)} was red before any task (pre-existing; not a task finding):`,
      );
      for (const check of repo.checks.filter((c) => !c.ok)) {
        lines.push(`  - ${check.name}: ${check.summary}`);
      }
    }
    return;
  }
  if (base.ok) {
    lines.push(`- base ${short(base.commit)}: green`);
    return;
  }
  lines.push(
    `- base ${short(base.commit)} was red before any task (pre-existing; not a task finding):`,
  );
  for (const check of base.checks.filter((c) => !c.ok)) {
    lines.push(`  - ${check.name}: ${check.summary}`);
  }
}
