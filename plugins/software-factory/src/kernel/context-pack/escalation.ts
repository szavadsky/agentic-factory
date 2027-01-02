/**
 * The standalone escalation: what an architect pack carries for an unconsumed
 * upscope raise or standalone stopping park (`blocked`, `moot`, or
 * `do-not-integrate`).
 */

import type { ConsultContext } from "../boundary-types.js";
import { outcomeUpscope } from "../output-kind.js";
import { ENDING_CONCERN_STEP } from "../record.js";
import { acceptedLastAgentUpscope } from "../standalone-escalation.js";
import { isStandaloneStopCause } from "../task-ending.js";
import type { RecordedConcern, StepRecord } from "../types.js";
import { taskBranchName, taskWorktreesRoot } from "../worktree.js";
import type { UpscopeEscalation } from "./types.js";

function isArchitectDecision(record: StepRecord): boolean {
  return (
    record.step === "architect" &&
    record.actor === "agent" &&
    record.outcome?.decision !== undefined
  );
}

function isStandaloneStopPark(record: StepRecord): boolean {
  return (
    record.step === "park" &&
    record.slug !== undefined &&
    Boolean(record.endedAt) &&
    isStandaloneStopCause(record.cause?.kind)
  );
}

function isUpscopeRaise(context: ConsultContext, record: StepRecord): boolean {
  if (record.slug === undefined || !record.endedAt) return false;
  if (record.cause?.kind === "upscope") return true;
  if (outcomeUpscope(record.outcome) === undefined) return false;
  const flows = context.runtime?.configs?.process?.flows;
  const task = context.tasks?.find((entry) => entry.slug === record.slug);
  const flow = task && flows ? flows[task.flow] : undefined;
  if (!task || !flow) return true;
  return (
    acceptedLastAgentUpscope(context.records, task.slug, flow, task.revision)
      ?.seq === record.seq
  );
}

function stopConcerns(
  records: readonly StepRecord[],
  park: StepRecord,
  endingRecord: StepRecord | undefined,
): RecordedConcern[] {
  const seen = new Set<string>();
  const out: RecordedConcern[] = [];
  const add = (concern: RecordedConcern) => {
    if (concern.dismiss === "immaterial") return;
    const key = `${concern.kind}\0${concern.text}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(concern);
  };
  const ending = records
    .filter(
      (entry) =>
        entry.step === ENDING_CONCERN_STEP &&
        entry.slug === park.slug &&
        entry.seq <= park.seq,
    )
    .sort((a, b) => a.seq - b.seq);
  for (const rec of ending) {
    for (const concern of rec.outcome?.concerns ?? []) add(concern);
  }
  for (const concern of endingRecord?.outcome?.concerns ?? []) add(concern);
  return out;
}

/**
 * The escalation still before the architect: the last unconsumed upscope raise
 * or standalone stopping park's branch, head, answer and concerns. There is no
 * same-iteration filter, so a raise in iteration N reaches a consult in N+1
 * until an architect decision consumes it.
 */
export function upscopeEscalation(
  context: ConsultContext,
): UpscopeEscalation | undefined {
  const raise = context.records
    .filter(
      (record) =>
        isStandaloneStopPark(record) || isUpscopeRaise(context, record),
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  if (raise === undefined) return undefined;
  const slug = raise.slug;
  if (slug === undefined) return undefined;
  const consumed = context.records.some(
    (record) => isArchitectDecision(record) && record.seq > raise.seq,
  );
  if (consumed) return undefined;
  const isStop = raise.step === "park";
  const lastAgent =
    !isStop && raise.outcome !== undefined
      ? raise
      : ((isStop && raise.parkEvidence?.seq !== undefined
          ? context.records.find(
              (record) => record.seq === raise.parkEvidence?.seq,
            )
          : undefined) ??
        context.records
          .filter(
            (record) =>
              record.slug === slug &&
              record.actor === "agent" &&
              record.endedAt &&
              record.outcome !== undefined &&
              (!isStop || record.seq < raise.seq),
          )
          .sort((a, b) => a.seq - b.seq)
          .at(-1));
  const head = isStop
    ? (raise.parkEvidence?.commit ??
      raise.commit ??
      lastAgent?.commit ??
      context.state.tasks[slug]?.commit)
    : (lastAgent?.commit ?? raise.commit ?? context.state.tasks[slug]?.commit);
  const summary = isStop
    ? raise.cause
      ? `${raise.cause.kind}: ${raise.cause.detail}`
      : (lastAgent?.outcome?.summary ?? "no summary recorded")
    : (raise.outcome?.summary ??
      raise.cause?.detail ??
      lastAgent?.outcome?.summary ??
      "no summary recorded");
  return {
    slug,
    class: "bigger",
    branch: taskBranchName(context.runtime, slug),
    worktree: taskWorktreesRoot(context.runtime, slug),
    ...(head ? { head } : {}),
    summary,
    concerns: isStop
      ? stopConcerns(context.records, raise, lastAgent)
      : (lastAgent?.outcome?.concerns ?? []),
  };
}
