/** The mechanical report's Markdown and the events that count as trouble. */

import { oneLine } from "../../core/text.js";
import { formatCause } from "../cause.js";
import { implementOutput } from "../output-kind.js";
import type { StatusTask } from "../status-types.js";
import { recordPath } from "../store.js";
import type { CauseKind, StepRecord } from "../types.js";
import { REPORT_STEP, type ReportInput } from "./types.js";

/** Failed records with these causes are trouble whatever step they ran. */
const TROUBLE_CAUSES: ReadonlySet<CauseKind | string> = new Set<CauseKind>([
  "conflict",
  "infra",
  "merge-failed",
  "stuck",
]);

function failedGates(record: StepRecord): string[] {
  return (record.checks ?? [])
    .filter((check) => !check.ok && !check.skipped && !check.advisory)
    .map((check) => check.name);
}

/** What went wrong in one record; undefined for a record with no trouble. */
function troubleOf(record: StepRecord): string | undefined {
  // A failing report agent must not bring reports on itself.
  if (record.step === REPORT_STEP || record.skipped) return undefined;
  if (record.step === "park") {
    return record.cause ? `parked: ${formatCause(record.cause)}` : "parked";
  }
  const cicd = record.outcome?.cicdConcern;
  if (cicd) return `CI/CD ${cicd.kind}: ${cicd.summary}`;
  if (record.cicdEscalation) return "CI/CD incident escalated";
  if (record.ok !== false) return undefined;
  if (record.stop?.kind === "infra") {
    return `infra fault: ${record.stop.cause}`;
  }
  const gates = failedGates(record);
  if (gates.length > 0) return `red gate: ${gates.join(", ")}`;
  if (record.cause && TROUBLE_CAUSES.has(record.cause.kind)) {
    return formatCause(record.cause);
  }
  return undefined;
}

/** One line per troubled record, naming its task or step and record. */
export function troubleEvents(records: readonly StepRecord[]): string[] {
  return records.flatMap((record) => {
    const what = troubleOf(record);
    return what === undefined
      ? []
      : [
          `${record.slug ?? record.step}: ${oneLine(what)} (${recordPath(record)})`,
        ];
  });
}

function section(title: string, lines: readonly string[]): string[] {
  return lines.length === 0
    ? []
    : ["", `## ${title}`, ...lines.map((l) => `- ${l}`)];
}

function names(label: string, items: readonly string[]): string[] {
  return items.length === 0 ? [] : [`${label}: ${items.join(", ")}`];
}

function parkLine(task: StatusTask): string {
  const cause = task.cause ? ` — ${oneLine(formatCause(task.cause))}` : "";
  return `parked ${task.slug}${cause}${task.record ? ` (${task.record})` : ""}`;
}

function taskLines(input: ReportInput): string[] {
  const { tasks, distance } = input.status;
  const landed = input.window.flatMap((record) =>
    record.step === "merge" && record.ok === true && record.slug
      ? [
          record.commit
            ? `${record.slug} (${record.commit.slice(0, 10)})`
            : record.slug,
        ]
      : [],
  );
  const counts = Object.entries(tasks)
    .map(([group, list]) => `${group} ${list.length}`)
    .join(", ");
  return [
    counts,
    ...names("landed in the window", landed),
    ...names("running", input.running),
    ...names("pending", distance.pending),
    ...tasks.parked.map(parkLine),
  ];
}

/** The latest upscope each task raised in the window. */
function upscopeLines(window: readonly StepRecord[]): string[] {
  const raised = new Map<string, string>();
  for (const record of window) {
    const upscope = implementOutput.upscope(record.outcome);
    if (record.slug && upscope) raised.set(record.slug, oneLine(upscope));
  }
  return [...raised].map(([slug, text]) => `${slug}: ${text}`);
}

function cicdLines(input: ReportInput): string[] {
  const { cicdConcern, cicdEscalationsDue, cicdCoalesced, tasks } = input.state;
  const repairs = input.status.tasks.open
    .map((task) => task.slug)
    .filter((slug) => tasks[slug]?.type === "cicd-repair");
  return [
    ...(cicdConcern
      ? [
          `open ${cicdConcern.kind} concern from ${cicdConcern.slug}: ${oneLine(cicdConcern.summary)}`,
        ]
      : []),
    ...names("open repair tasks", repairs),
    ...(cicdEscalationsDue?.length
      ? [`incidents awaiting escalation: ${cicdEscalationsDue.length}`]
      : []),
    ...(cicdCoalesced?.length
      ? [`repeats joined to owned incidents: ${cicdCoalesced.length}`]
      : []),
  ];
}

function usd(value: number | null): string {
  return value === null ? "unknown" : `$${value.toFixed(2)}`;
}

function turnLines(input: ReportInput): string[] {
  const byStep = new Map<string, number>();
  for (const record of input.window) {
    if (record.actor !== "agent") continue;
    byStep.set(record.step, (byStep.get(record.step) ?? 0) + 1);
  }
  const total = [...byStep.values()].reduce((sum, n) => sum + n, 0);
  const steps = [...byStep]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([step, count]) => `${step} ${count}`);
  const { cost } = input.status;
  return [
    `turns in the window: ${total}${steps.length > 0 ? ` (${steps.join(", ")})` : ""}`,
    `spend in the window: ${usd(input.spendUsd)}`,
    `goal spend: list ${usd(cost.listCostUsd)}, harness ${usd(cost.harnessCostUsd)}, unpriced turns ${cost.unpricedTurns}`,
  ];
}

function backpressureLines(input: ReportInput): string[] {
  const leases = input.status.leases;
  if (!leases) return [];
  const full = leases.conflicts.map((conflict) => conflict.name);
  return [
    `leases: ${leases.holds.length} held, ${leases.waiting.length} waiting`,
    ...names("conflicting limits", full),
  ];
}

function openConcernReportLines(input: ReportInput): string[] {
  const concerns = input.status.openConcerns;
  if (concerns.length === 0) return [];
  const byKind = new Map<string, number>();
  for (const concern of concerns) {
    byKind.set(concern.kind, (byKind.get(concern.kind) ?? 0) + 1);
  }
  return [
    `${concerns.length} open: ${[...byKind].map(([kind, n]) => `${kind} ${n}`).join(", ")}`,
    ...concerns.map((concern) => {
      const id = concern.id === undefined ? "" : `${concern.id} `;
      const record = concern.record === undefined ? "" : ` (${concern.record})`;
      return `${id}${concern.kind}: ${oneLine(concern.text)} — ${concern.source}${record}`;
    }),
  ];
}

export function renderReport(input: ReportInput): string {
  const { status } = input;
  const until = new Date(input.until).toISOString();
  const stop = status.stop
    ? [
        `- stopped: ${status.stop.reason}${status.stop.cause ? ` — ${oneLine(status.stop.cause)}` : ""}`,
      ]
    : [];
  return [
    `# Report ${status.goal} ${until}`,
    "",
    `- trigger: ${input.trigger}`,
    `- window: ${new Date(input.since).toISOString()} to ${until}`,
    `- goal: ${status.status}, iteration ${status.iteration}`,
    ...stop,
    "",
    status.summary.text,
    ...section("Trouble", input.troubles),
    ...section("Tasks", taskLines(input)),
    ...section("Upscopes", upscopeLines(input.window)),
    ...section("CI/CD fixes needed", cicdLines(input)),
    ...section("Turns and spend", turnLines(input)),
    ...section("Backpressure", backpressureLines(input)),
    ...section("Open concerns", openConcernReportLines(input)),
    "",
  ].join("\n");
}
