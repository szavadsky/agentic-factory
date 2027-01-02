/** Shared pack headings and list-line helpers. */

import type { OpenDebt } from "../derive.js";
import type { PromptLibrary } from "../prompts.js";
import type { ReportTask, State } from "../types.js";
import type { PackSection } from "./types.js";

/** The headings a compact section renders above its summary and link. */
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
  concernHistory: "## Concern history",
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

/** One register line: the id the architect closes, then what the debt is and where it came from. */
export function debtRegisterLine(debt: OpenDebt): string {
  const id = debt.id ? `${debt.id} ` : "";
  return `- ${id}${debt.text}${
    debt.evidence ? ` (${debt.evidence})` : ""
  } — ${debt.source}${debt.earlier ? `; reopened after ${debt.earlier}` : ""}`;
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
