/** The prepared brief of one execution review turn. */

import { formatCause } from "./cause.js";
import { deriveConcerns } from "./concern-dispositions.js";
import { heldByConcern } from "./context-pack/misc.js";
import {
  isCompletedExecutionReview,
  lastCompletedExecutionReview,
  lastLookSeq,
} from "./execution-review-records.js";
import { openTask } from "./derive.js";
import type { Hold } from "./mailbox/types.js";
import { techLeadConcernBatch } from "./plan-check-concerns.js";
import type {
  FlowDefinition,
  State,
  StepRecord,
  TaskFile,
  TaskStatus,
} from "./types.js";

export interface ExecutionReviewBriefInput {
  records: readonly StepRecord[];
  tasks: readonly TaskFile[];
  state: Pick<State, "tasks">;
  holds?: readonly Hold[];
  flows?: Readonly<Record<string, FlowDefinition>>;
}

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "merged",
  "finished",
  "parked",
  "cancelled",
]);

function sortedBySeq(records: readonly StepRecord[]): StepRecord[] {
  return [...records].sort((a, b) => a.seq - b.seq);
}

interface EndedEvent {
  slug: string;
  ending: string;
  milestone: string;
  summary: string;
  remarkables: string[];
}

function lastAgentOutcome(
  records: readonly StepRecord[],
  slug: string,
  upToSeq: number,
): StepRecord["outcome"] {
  return [...records]
    .filter(
      (rec) =>
        rec.seq <= upToSeq &&
        rec.slug === slug &&
        rec.actor === "agent" &&
        rec.endedAt !== undefined &&
        rec.outcome !== undefined,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1)?.outcome;
}

function endingLabel(rec: StepRecord, status: TaskStatus | undefined): string {
  if (rec.step === "merge")
    return status === "finished" ? "finished" : "merged";
  if (rec.step === "finish") return "finished";
  if (rec.step === "park") return "parked";
  if (rec.step === "cancel") return "cancelled";
  return rec.step;
}

function endedEvents(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  state: Pick<State, "tasks">,
  lastLook: number,
): EndedEvent[] {
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  const events: EndedEvent[] = [];
  for (const rec of records) {
    if (rec.seq <= lastLook || !rec.endedAt || rec.slug === undefined) continue;
    const terminal =
      rec.step === "park" ||
      (rec.step === "cancel" && rec.actor === "script") ||
      ((rec.step === "merge" || rec.step === "finish") && rec.ok === true);
    if (!terminal) continue;
    const slug = rec.slug;
    const task = bySlug.get(slug);
    const outcome = lastAgentOutcome(records, slug, rec.seq);
    const cause =
      rec.step === "park" || rec.step === "cancel" ? rec.cause : undefined;
    const summary = cause
      ? formatCause(cause)
      : (outcome?.summary ?? "no summary");
    events.push({
      slug,
      ending: endingLabel(rec, state.tasks[slug]?.status),
      milestone: task?.milestone ?? "none",
      summary,
      remarkables: outcome?.remarkables ?? [],
    });
  }
  return events;
}

function endedLines(events: readonly EndedEvent[]): string[] {
  if (events.length === 0) return ["none"];
  const lines: string[] = [];
  for (const event of events) {
    lines.push(
      `- ${event.slug} — ${event.ending} — milestone: ${event.milestone} — ${event.summary}`,
    );
    for (const remarkable of event.remarkables)
      lines.push(`  - remarkable: ${remarkable}`);
  }
  return lines;
}

function taskLine(task: TaskFile, state: Pick<State, "tasks">): string {
  const taskState = state.tasks[task.slug];
  const deps = task.deps.length > 0 ? task.deps.join(", ") : "none";
  const fields = [
    `title: ${task.title}`,
    `status: ${taskState?.status ?? "new"}`,
    `milestone: ${task.milestone ?? "none"}`,
    `type: ${task.type ?? task.kind}`,
    `tier: ${task.tier ?? "default"}`,
    `order: ${task.order ?? "none"}`,
    `deps: ${deps}`,
    `origin: ${task.source}`,
    `turns: ${taskState?.turns ?? 0}`,
  ];
  return `- ${task.slug} — ${fields.join("; ")}`;
}

function concernLines(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  holds: readonly Hold[],
  state: Pick<State, "tasks">,
  flows: Readonly<Record<string, FlowDefinition>> | undefined,
): string[] {
  const batch = techLeadConcernBatch(records, tasks, holds, undefined, state);
  if (batch.concerns.length === 0) return ["none"];
  const derived = deriveConcerns(records, { tasks, holds, flows });
  const held = heldByConcern(batch.concerns, holds);
  const lines: string[] = [];
  for (const concern of batch.concerns) {
    const detail = derived.concerns.get(concern.id);
    const raisers = detail?.raisers
      .map((raiser) => raiser.slug ?? raiser.step ?? "goal")
      .join(", ");
    const blocks = held.get(concern.id) ?? [];
    lines.push(
      `- ${concern.id} [${concern.kind}] ${concern.text}${concern.evidence ? ` (${concern.evidence})` : ""} — raiser: ${raisers || concern.source} — blocks: ${blocks.length > 0 ? blocks.join(", ") : "none"}`,
    );
  }
  return lines;
}

function lastReviewLines(records: readonly StepRecord[]): string[] {
  const review = lastCompletedExecutionReview(records);
  const result = review?.outcome?.executionReview;
  if (!result) return ["none"];
  const lines: string[] = [];
  for (const decision of result.decisions)
    lines.push(`- ${decision.slug}: ${decision.decision} — ${decision.reason}`);
  for (const concern of result.concerns)
    lines.push(
      `- concern ${concern.id}: ${concern.action} — ${concern.reason}`,
    );
  if (result.consult !== "none")
    lines.push(`- consult: ${result.consult} — ${result.ask ?? ""}`);
  return lines.length > 0 ? lines : ["none"];
}

function standingCallLines(records: readonly StepRecord[]): string[] {
  const architect = [...records]
    .filter(
      (rec) =>
        rec.actor === "agent" &&
        rec.step === "architect" &&
        rec.endedAt !== undefined,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  const review = [...records]
    .filter(
      (rec) =>
        isCompletedExecutionReview(rec) &&
        (architect === undefined || rec.seq > architect.seq),
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  const result = review?.outcome?.executionReview;
  if (!result || result.consult === "none") return ["none"];
  return [`- consult: ${result.consult} — ${result.ask ?? ""}`];
}

/** Builds the review brief the tech lead reads as `execution_review`. */
export function executionReviewBrief(input: ExecutionReviewBriefInput): string {
  const records = sortedBySeq(input.records);
  const holds = input.holds ?? [];
  const lastLook = lastLookSeq(records);
  const bySlug = [...input.tasks].sort((a, b) => a.slug.localeCompare(b.slug));
  const open = bySlug.filter((task) => openTask(input.state.tasks[task.slug]));
  const unstarted = open.filter((task) => {
    const status = input.state.tasks[task.slug]?.status;
    return (
      input.state.tasks[task.slug]?.started !== true &&
      (status === undefined || !TERMINAL_STATUSES.has(status))
    );
  });
  const onHold = unstarted.filter((task) => task.onHold !== undefined);
  const deferred = unstarted.filter((task) => task.deferred !== undefined);
  const lines = [
    "# Execution review",
    "",
    "## Ended since your last look",
    ...endedLines(endedEvents(records, input.tasks, input.state, lastLook)),
    "",
    "## Open tasks",
    ...(open.length > 0
      ? open.map((task) => taskLine(task, input.state))
      : ["none"]),
    "",
    "## On hold",
    ...(onHold.length > 0
      ? onHold.map((task) => `- ${task.slug}: ${task.onHold}`)
      : ["none"]),
    "",
    "## Deferred",
    ...(deferred.length > 0
      ? deferred.map((task) => `- ${task.slug}: ${task.deferred}`)
      : ["none"]),
    "",
    "## Concerns passed to you",
    ...concernLines(records, input.tasks, holds, input.state, input.flows),
    "",
    "## Reasons of your last review",
    ...lastReviewLines(records),
    "",
    "## Standing call for the architect",
    ...standingCallLines(records),
  ];
  return lines.join("\n");
}
