/** One appender per pack section. */

import { artifactSummary } from "../agent/prepared-context.js";
import { unrunGateLines } from "../baseline.js";
import type { BaseGateState } from "../baseline-types.js";
import { formatCause } from "../cause.js";
import type { OpenDebt } from "../derive.js";
import { openTask } from "../derive.js";
import { renderInfraSection } from "../infra.js";
import type { WasteSpikeProposal } from "../metrics/types.js";
import type { PromptLibrary } from "../prompts.js";
import type { ReportTask, ReportView, State } from "../types.js";
import { cappedSummary, forwardedLine } from "./bounds.js";
import { formatScope } from "./code-map.js";
import { heldByConcern } from "./misc.js";
import { formatPlanFinding, numberedPlanFindings } from "./plan-findings.js";
import type { ContextPackInput, PackSection } from "./types.js";

/** The headings a full section and its collapsed link share, so only the body differs. */
export const SECTION_HEADINGS = {
  paths: "## Paths",
  tasks: "## Task status",
  escalation: "## Escalated task (upscope)",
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
    case "spikeProposals":
      return `${SECTION_HEADINGS.spikeProposals}\n${prompts.render("pack-spike-proposals", {}).trimEnd()}`;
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

/** One register line: the id the architect closes, then what the debt is and where it came from. */
export function debtRegisterLine(debt: OpenDebt): string {
  const id = debt.id ? `${debt.id} ` : "";
  return `- ${id}${debt.text}${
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
  lines.push("", title);
  for (const entry of entries) lines.push(entry);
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
    openTask(input.state.tasks[slug]),
  ).length;
  return `- \`${name}\`: ${epic.done ? "done" : "open"} — subarchitect ${epic.decision ?? "no turn"}; ${open} open ${open === 1 ? "task" : "tasks"}${epicSummarySuffix(name, input)}`;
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
  const open = rows.filter((row) => openTask(row));
  for (const row of open)
    lines.push(
      `| ${row.slug} | ${row.status} | ${row.kind} | ${row.round} | ${row.turns} | ${(deps.get(row.slug) ?? []).join(",") || "-"} | ${short(row.commit)} |`,
    );
  if (open.length === 0) lines.push("| (none yet) | | | | | | |");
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

/**
 * Display check for an unlanded dep: a task whose status is not merged or
 * finished, or a milestone with such a member. An unknown dep reads as
 * waiting, matching derive's pending. Continuations resolve in derive only;
 * the pack reports raw statuses.
 */
export function depWaiting(tasks: State["tasks"], dep: string): boolean {
  const direct = tasks[dep];
  if (direct !== undefined) {
    return direct.status !== "merged" && direct.status !== "finished";
  }
  let known = false;
  for (const task of Object.values(tasks)) {
    if (task.milestone !== dep) continue;
    known = true;
    if (task.status !== "merged" && task.status !== "finished") return true;
  }
  return !known;
}

/** Pending/ready tasks and the deps each still waits on. */
export function pendingLines(
  state: State,
  pending: readonly ReportTask[],
  deps: ReadonlyMap<string, readonly string[]>,
): string[] {
  return pending.map((task) => {
    const waiting = (deps.get(task.slug) ?? []).filter((dep) => {
      return depWaiting(state.tasks, dep);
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
  );
  const notRun = review.notRun ?? [];
  if (notRun.length > 0) lines.push(`- ${notRun.join("; ")}`);
  for (const finding of numberedPlanFindings(review))
    lines.push(formatPlanFinding(finding));
}

export function appendWaste(lines: string[], input: ContextPackInput): void {
  if (!input.previousWaste) return;
  lines.push("", SECTION_HEADINGS.previousWaste);
  for (const line of input.previousWaste.split("\n")) lines.push(line);
}

export function appendAssessment(
  lines: string[],
  input: ContextPackInput,
): void {
  const assessment = input.assessment?.trim();
  if (!assessment) return;
  lines.push("", SECTION_HEADINGS.assessment);
  lines.push(`- ${cappedSummary(artifactSummary(assessment))}`);
  if (input.assessmentPath) lines.push(`- assessment: ${input.assessmentPath}`);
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
  const lines = [sectionHeading("spikeProposals", prompts)];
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
 * The forwarded concerns. A concern the concern turn marked blocking carries
 * the tasks its hold withholds; one it forwarded renders unchanged.
 */
export function appendForwarded(
  lines: string[],
  input: ContextPackInput,
): void {
  if (input.forwarded.length === 0) return;
  const heldBy = heldByConcern(input.forwarded, input.holds ?? []);
  lines.push("", SECTION_HEADINGS.forwarded);
  for (const concern of input.forwarded) {
    lines.push(forwardedLine(concern, heldBy.get(concern.id) ?? []));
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
  for (const debt of input.debts) lines.push(debtRegisterLine(debt));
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
  view: ReportView,
  prompts: PromptLibrary,
): void {
  if (!input.codeMap || input.codeMap.length === 0) return;
  lines.push("", sectionHeading("codeMap", prompts));
  if (input.scope) {
    const open = view.groups.open.length;
    lines.push(formatScope(input.scope, open));
  }
  for (const entry of input.codeMap) lines.push(`- ${entry}`);
}

/** Repeats coalesced to owned incidents: source, disposition and no-run. */
function appendCoalesced(
  lines: string[],
  coalesced: ContextPackInput["cicdCoalesced"],
): void {
  if (!coalesced || coalesced.length === 0) return;
  lines.push("", "### Coalesced goal-branch CI/CD repeats");
  for (const repeat of coalesced) {
    const d = repeat.disposition;
    const owner = d.slug
      ? `; repair task \`${d.slug}\``
      : d.resolvedSeq !== undefined
        ? `; ${d.kind === "escalation" ? "cicd-escalation" : "architect"} record #${d.resolvedSeq}`
        : "";
    const advisory = d.couldNotStart ? ", advisory" : "";
    lines.push(
      `- \`${repeat.source}\` (record #${repeat.concernSeq}): coalesced to record #${d.seq} (${d.outcome}${advisory}${owner}); disposition from \`${d.source}\`; no pipeline run`,
    );
  }
}

export function appendInfra(lines: string[], input: ContextPackInput): void {
  lines.push("");
  for (const line of renderInfraSection(
    input.setup,
    input.gates,
    input.repoConfigPath,
  ).split("\n"))
    lines.push(line);
  const c = input.cicdConcern;
  if (c) {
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
    if (c.blocking === false) {
      lines.push(
        "- advisory: development dispatch continues while this concern stays open",
      );
    }
  }
  appendCoalesced(lines, input.cicdCoalesced);
  const orphans = input.cicdOrphanedSkips;
  if (orphans && orphans.length > 0) {
    lines.push(
      "",
      "### Orphaned CI/CD skips (failed repair or architect plan)",
    );
    for (const entry of orphans) {
      const tests = entry.tests.map((test) => `\`${test}\``).join(", ");
      lines.push(
        `- ${tests} — ${entry.cause} (repair \`${entry.repairSlug}\`)`,
      );
    }
    lines.push(
      "- resolution: the skipped tests stay disabled until a repair re-enables them; plan the fix so a later repair can re-own them",
    );
  }
}

function appendBaseStatus(lines: string[], base: BaseGateState): void {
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
  appendBaseStatus(lines, base);
  if (base.unrun) {
    lines.push(
      "- gates the base did not run (it assigns no failure there to a task):",
      ...unrunGateLines(base.unrun).map((line) => `  ${line}`),
    );
  }
}
