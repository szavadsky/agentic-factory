/** The prepared brief of one execution review turn. */

import { oneLine } from "../core/text.js";
import { pendingCall } from "./architect-call.js";
import { formatCause } from "./cause.js";
import { heldWork, undecidedConcerns } from "./execution-review-concerns.js";
import {
  isCompletedExecutionReview,
  lastLook,
} from "./execution-review-records.js";
import { openTask } from "./derive.js";
import { waitingFollowUpSlugs } from "./follow-up-review.js";
import { bySeq } from "./record-time.js";
import type {
  Outcome,
  State,
  StepRecord,
  TaskFile,
  TaskStatus,
} from "./types.js";

import type { ExecutionReviewBriefInput } from "./execution-review-types.js";

export type { ExecutionReviewBriefInput } from "./execution-review-types.js";

interface EndedEvent {
  slug: string;
  ending: string;
  milestone: string;
  summary: string;
  remarkables: string[];
}

function endingLabel(rec: StepRecord, status: TaskStatus | undefined): string {
  if (rec.step === "merge")
    return status === "finished" ? "finished" : "merged";
  if (rec.step === "finish") return "finished";
  if (rec.step === "park") return "parked";
  if (rec.step === "cancel") return "cancelled";
  return rec.step;
}

/** Whether `rec` ends its task's flow. */
function endsFlow(rec: StepRecord): boolean {
  if (rec.step === "park") return true;
  if (rec.step === "cancel") return rec.actor === "script";
  return (rec.step === "merge" || rec.step === "finish") && rec.ok === true;
}

/** One ended flow: the last agent's summary, and what any of its turns found remarkable. */
function endedEvent(
  rec: StepRecord & { slug: string },
  turns: readonly Outcome[],
  milestone: string | undefined,
  status: TaskStatus | undefined,
): EndedEvent {
  const cause =
    rec.step === "park" || rec.step === "cancel" ? rec.cause : undefined;
  const summary = cause
    ? formatCause(cause)
    : (turns.at(-1)?.summary.split(/\n\s*\n/, 1)[0] ?? "no summary");
  const remarkables = turns.flatMap((turn) => turn.remarkables ?? []);
  return {
    slug: rec.slug,
    ending: endingLabel(rec, status),
    milestone: milestone ?? "none",
    summary: oneLine(summary),
    remarkables: [...new Set(remarkables.map(oneLine))],
  };
}

function endedEvents(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  state: Pick<State, "tasks">,
  lastLook: number,
): EndedEvent[] {
  const milestones = new Map(tasks.map((task) => [task.slug, task.milestone]));
  const open = new Map<string, Outcome[]>();
  const events: EndedEvent[] = [];
  for (const rec of records) {
    const { slug } = rec;
    if (slug === undefined || !rec.endedAt) continue;
    const turns = open.get(slug) ?? [];
    if (!endsFlow(rec)) {
      if (rec.actor === "agent" && rec.outcome !== undefined)
        open.set(slug, [...turns, rec.outcome]);
      continue;
    }
    open.delete(slug);
    if (rec.seq > lastLook)
      events.push(
        endedEvent(
          { ...rec, slug },
          turns,
          milestones.get(slug),
          state.tasks[slug]?.status,
        ),
      );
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

function openTaskLine(
  task: TaskFile,
  state: Pick<State, "tasks">,
  waiting: ReadonlySet<string>,
): string {
  const taskState = state.tasks[task.slug];
  const status = taskState?.status ?? "new";
  const deps = task.deps.length > 0 ? task.deps.join(", ") : "none";
  const fields = [
    `title: ${task.title}`,
    `status: ${taskState?.started && status !== "parked" ? "started" : status}`,
    `milestone: ${task.milestone ?? "none"}`,
    `type: ${task.type ?? task.kind}`,
    `tier: ${task.tier ?? "default"}`,
    `order: ${task.order ?? "none"}`,
    `deps: ${deps}`,
    `origin: ${task.source}`,
    `turns: ${taskState?.turns ?? 0}`,
    ...(waiting.has(task.slug) ? ["waits for your approval"] : []),
  ];
  return `- ${task.slug} — ${fields.join("; ")}`;
}

function undecidedLines({
  derived,
  holds,
}: Pick<ExecutionReviewBriefInput, "derived" | "holds">): string[] {
  const held = heldWork(derived, holds);
  const lines = undecidedConcerns(derived).map((concern) => {
    const raisers = concern.raisers
      .map((raiser) => raiser.slug ?? raiser.step ?? "goal")
      .join(", ");
    const evidence = concern.evidence ? ` (${concern.evidence})` : "";
    return `- ${concern.id} [${concern.kind}] ${concern.text}${evidence} — raiser: ${raisers || concern.source} — blocks: ${held.get(concern.id)?.join(", ") ?? "none"}${derived.dispositions.has(concern.id) ? "" : " — not sorted by the PM yet"}`;
  });
  return lines.length > 0 ? lines : ["none"];
}

function lastReviewLines(records: readonly StepRecord[]): string[] {
  const review = records.findLast(isCompletedExecutionReview);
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
  const call = pendingCall(records);
  if (!call) return ["none"];
  return [`- consult: ${call.consult} — ${call.ask}`];
}

/** Builds the review brief the tech lead reads as `execution_review`. */
export function executionReviewBrief(input: ExecutionReviewBriefInput): string {
  const records = [...input.records].sort(bySeq);
  const lookSeq = lastLook(records)?.seq ?? 0;
  const bySlug = [...input.tasks].sort((a, b) => a.slug.localeCompare(b.slug));
  const open = bySlug.filter((task) => openTask(input.state.tasks[task.slug]));
  const unstarted = open.filter(({ slug }) => {
    const task = input.state.tasks[slug];
    return task?.started !== true && task?.status !== "parked";
  });
  const waiting = waitingFollowUpSlugs(input.tasks, records, input.state);
  const onHold = unstarted.filter((task) => task.onHold !== undefined);
  const deferred = unstarted.filter((task) => task.deferred !== undefined);
  const lines = [
    "# Execution review",
    "",
    "## Ended since your last look",
    ...endedLines(endedEvents(records, input.tasks, input.state, lookSeq)),
    "",
    "## Open tasks",
    ...(open.length > 0
      ? open.map((task) => openTaskLine(task, input.state, waiting))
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
    "## Open concerns",
    ...undecidedLines(input),
    "",
    "## Reasons of your last review",
    ...lastReviewLines(records),
    "",
    "## Standing call for the architect",
    ...standingCallLines(records),
  ];
  return lines.join("\n");
}
