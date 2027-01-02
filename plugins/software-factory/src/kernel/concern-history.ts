/**
 * The kernel-written concern decision history folder. Every concern identity
 * appears with its raisers, count, evidence, standing decision (reasons and
 * the earlier decision a reopen attached) and the task that came out of it,
 * dismissed and open ones included; the remarkables sit beside them. The
 * folder is derived from records and never read back for routing.
 */

import { oneLine } from "../core/text.js";
import type {
  ConcernDisposition,
  ConcernHoldRef,
  DerivedConcern,
} from "./concern-disposition-types.js";
import { deriveConcerns } from "./concern-dispositions.js";
import { resolveConcernRef } from "./concern-identities.js";
import { decisionText } from "./concern-state.js";
import { epicByTask, visibleToPackAudience } from "./context-pack/debt.js";
import type { ConcernAudience } from "./context-pack/types.js";
import { PLAN_CHECK_STEP } from "./steps.js";
import { TESTER_STEP } from "./tester-types.js";
import type {
  ConcernDecisionSummary,
  ConcernHistoryPack,
} from "./concern-history-types.js";
import type {
  ArtifactStore,
  FlowDefinition,
  StepRecord,
  TaskFile,
} from "./types.js";

/** Goal-relative directory holding the concern decision history. */
export const CONCERN_HISTORY_DIR = "concern-history";

const CONCERNS_REL = `${CONCERN_HISTORY_DIR}/concerns.md`;
const REMARKABLES_REL = `${CONCERN_HISTORY_DIR}/remarkables.md`;

interface ConcernHistoryScope {
  tasks?: readonly TaskFile[];
  holds?: readonly ConcernHoldRef[];
  flows?: Readonly<Record<string, FlowDefinition>>;
  audience?: ConcernAudience;
}

interface HistoryContext {
  bySeq: ReadonlyMap<number, StepRecord>;
  closedHolds: ReadonlyMap<string, ConcernHoldRef>;
  bareHolds: ReadonlyMap<string, ConcernHoldRef>;
  citations: ReadonlyMap<string, readonly string[]>;
}

function sortedRecords(records: readonly StepRecord[]): StepRecord[] {
  return [...records].sort((a, b) => a.seq - b.seq);
}

function recordLabel(rec: StepRecord): string {
  return `${rec.slug ?? rec.architect ?? "goal"} ${rec.step} r${rec.round}`;
}

function recordTime(rec: StepRecord): number {
  return Date.parse(rec.endedAt ?? rec.startedAt);
}

function holdRefs(
  holds: readonly ConcernHoldRef[],
  aliases: ReadonlyMap<string, readonly string[]>,
  closed: boolean,
): Map<string, ConcernHoldRef> {
  const refs = new Map<string, ConcernHoldRef>();
  for (const hold of holds) {
    if ((hold.closed !== undefined) !== closed) continue;
    for (const id of resolveConcernRef(aliases, hold.steer)) {
      const current = refs.get(id);
      if (current === undefined) {
        refs.set(id, hold);
        continue;
      }
      const currentMs = Date.parse(current.closedAt ?? "");
      const nextMs = Date.parse(hold.closedAt ?? "");
      if (
        !Number.isNaN(nextMs) &&
        (Number.isNaN(currentMs) || nextMs > currentMs)
      )
        refs.set(id, hold);
    }
  }
  return refs;
}

function citedTasks(
  tasks: readonly TaskFile[],
  aliases: ReadonlyMap<string, readonly string[]>,
): Map<string, string[]> {
  const byId = new Map<string, Set<string>>();
  for (const task of tasks) {
    for (const cite of task.concerns ?? []) {
      for (const id of resolveConcernRef(aliases, cite)) {
        const slugs = byId.get(id) ?? new Set<string>();
        slugs.add(task.slug);
        byId.set(id, slugs);
      }
    }
  }
  return new Map(
    [...byId].map(([id, slugs]) => [id, [...slugs].sort()] as const),
  );
}

function historyContext(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  holds: readonly ConcernHoldRef[],
  aliases: ReadonlyMap<string, readonly string[]>,
): HistoryContext {
  const bySeq = new Map<number, StepRecord>();
  for (const rec of records) bySeq.set(rec.seq, rec);
  return {
    bySeq,
    closedHolds: holdRefs(holds, aliases, true),
    bareHolds: holdRefs(holds, aliases, false),
    citations: citedTasks(tasks, aliases),
  };
}

function closedHoldDecided(
  concern: DerivedConcern,
  disposition: ConcernDisposition,
  ctx: HistoryContext,
): boolean {
  const closed = ctx.closedHolds.get(concern.id);
  return (
    disposition.kind === "dismissed" &&
    closed !== undefined &&
    closed.closed === disposition.reason
  );
}

function recordStepDecider(
  rec: StepRecord,
  disposition: ConcernDisposition,
): string {
  if (rec.step === PLAN_CHECK_STEP) return "plan checker";
  if (rec.step === TESTER_STEP) return "tester green";
  if (rec.step === "merge" || rec.step === "finish") {
    const action = rec.step === "merge" ? "merged" : "finished";
    return `task ${rec.slug ?? disposition.slug ?? "?"} ${action}`;
  }
  if (rec.step === "architect" || rec.step === "subarchitect")
    return disposition.kind === "addressed"
      ? "architect pack"
      : recordLabel(rec);
  return recordLabel(rec);
}

function deciderFor(
  disposition: ConcernDisposition,
  concern: DerivedConcern,
  ctx: HistoryContext,
): string {
  if (disposition.kind === "task" && disposition.slug)
    return `task ${disposition.slug}`;
  if (disposition.kind === "follow-up" && disposition.slug)
    return `follow-up task ${disposition.slug}`;
  if (disposition.kind === "duplicate")
    return `duplicate of ${disposition.of ?? "another concern"}`;
  if (disposition.kind === "plan-checker") return "plan checker";
  const rec = ctx.bySeq.get(disposition.seq);
  if (disposition.kind === "architect") {
    if (rec?.step === PLAN_CHECK_STEP) return "plan checker";
    if (ctx.bareHolds.has(concern.id)) return "PM";
    return rec ? recordLabel(rec) : "architect";
  }
  if (closedHoldDecided(concern, disposition, ctx)) return "PM";
  if (rec) return recordStepDecider(rec, disposition);
  if (disposition.slug) return `task ${disposition.slug}`;
  return disposition.mechanical ? "kernel" : "records";
}

function lastPlanRecord(
  records: readonly StepRecord[],
  audience: ConcernAudience | undefined,
): StepRecord | undefined {
  let last: StepRecord | undefined;
  for (const rec of records) {
    if (rec.outcome === undefined) continue;
    if (audience?.kind === "epic") {
      if (rec.step === "subarchitect" && rec.architect === audience.epic)
        last = rec;
    } else if (rec.step === "architect") {
      last = rec;
    }
  }
  return last;
}

function decidedSincePlan(
  concern: DerivedConcern,
  disposition: ConcernDisposition,
  ctx: HistoryContext,
  plan: StepRecord | undefined,
): boolean {
  if (plan === undefined) return true;
  if (closedHoldDecided(concern, disposition, ctx)) {
    const closed = ctx.closedHolds.get(concern.id);
    const closedMs = Date.parse(closed?.closedAt ?? "");
    const planMs = recordTime(plan);
    if (!Number.isNaN(closedMs) && !Number.isNaN(planMs))
      return closedMs > planMs;
  }
  return disposition.seq > plan.seq;
}

function decisionSummary(
  concern: DerivedConcern,
  disposition: ConcernDisposition,
  ctx: HistoryContext,
): ConcernDecisionSummary {
  const task = disposition.slug;
  return {
    id: concern.id,
    kind: concern.kind,
    text: concern.text,
    decision: disposition.kind,
    decider: deciderFor(disposition, concern, ctx),
    ...(disposition.reason ? { reason: disposition.reason } : {}),
    ...(task ? { task } : {}),
  };
}

/** Concerns with a standing decision made since the audience's last plan. */
export function concernHistoryPack(
  records: readonly StepRecord[],
  scope: ConcernHistoryScope = {},
): ConcernHistoryPack {
  const sorted = sortedRecords(records);
  const tasks = scope.tasks ?? [];
  const holds = scope.holds ?? [];
  const bySlug = epicByTask(tasks);
  const { concerns, dispositions, aliases } = deriveConcerns(sorted, {
    tasks,
    holds,
    ...(scope.flows ? { flows: scope.flows } : {}),
    ...(scope.audience
      ? {
          includeRaise: (rec: StepRecord) =>
            visibleToPackAudience(rec, bySlug, scope.audience!),
        }
      : {}),
  });
  const ctx = historyContext(sorted, tasks, holds, aliases);
  const plan = lastPlanRecord(sorted, scope.audience);
  const decided = [...concerns.values()]
    .flatMap((concern) => {
      const disposition = dispositions.get(concern.id);
      if (!disposition) return [];
      if (!decidedSincePlan(concern, disposition, ctx, plan)) return [];
      return [
        {
          seq: disposition.seq,
          item: decisionSummary(concern, disposition, ctx),
        },
      ];
    })
    .sort((a, b) => a.seq - b.seq || a.item.id.localeCompare(b.item.id))
    .map((entry) => entry.item);
  return { decided };
}

function raiserText(concern: DerivedConcern, ctx: HistoryContext): string {
  const labels = concern.raisers.map((raiser) => {
    const rec = ctx.bySeq.get(raiser.seq);
    const who = rec
      ? recordLabel(rec)
      : `${raiser.slug ?? "goal"} ${raiser.step ?? "unknown"}`;
    const iteration = rec ? `, iteration ${rec.iteration}` : "";
    return `${who} (seq ${raiser.seq}${iteration})`;
  });
  if (labels.length === 0) return "0 times by none";
  return `${concern.occurrences} ${concern.occurrences === 1 ? "time" : "times"} by ${labels.join("; ")}`;
}

function concernBlock(
  concern: DerivedConcern,
  disposition: ConcernDisposition | undefined,
  ctx: HistoryContext,
): string[] {
  const status =
    disposition?.kind ?? (concern.open === false ? "not open" : "open");
  const evidence =
    concern.evidences.length > 0 ? concern.evidences.join("; ") : "none";
  const lines = [
    `## ${concern.id} — ${status} — ${concern.kind}`,
    `- what: ${oneLine(concern.text)}`,
    `- raised: ${raiserText(concern, ctx)}`,
    `- evidence: ${evidence}`,
  ];
  if (disposition) {
    lines.push(
      `- decision: ${disposition.kind}`,
      `- decided by: ${deciderFor(disposition, concern, ctx)}`,
      `- reason: ${oneLine(disposition.reason ?? "") || "none recorded"}`,
      `- task: ${disposition.slug ?? "none"}`,
    );
    if (disposition.of) lines.push(`- duplicate of: ${disposition.of}`);
  } else {
    lines.push(
      `- decision: ${concern.open === false ? "not open (legacy fyi)" : "open"}`,
    );
  }
  const cited = ctx.citations.get(concern.id);
  lines.push(
    `- cited by: ${cited && cited.length > 0 ? cited.join(", ") : "none"}`,
  );
  if (concern.earlier)
    lines.push(`- earlier decision: ${decisionText(concern.earlier)}`);
  return lines;
}

function renderConcernHistoryPage(
  concerns: ReadonlyMap<string, DerivedConcern>,
  dispositions: ReadonlyMap<string, ConcernDisposition>,
  ctx: HistoryContext,
): string {
  const entries = [...concerns.values()].sort(
    (a, b) => a.firstSeq - b.firstSeq || a.id.localeCompare(b.id),
  );
  const lines = [
    "# Concern history",
    "",
    "Kernel-written from records; read for context, never read back for routing.",
    "",
  ];
  if (entries.length === 0) {
    lines.push("No concerns recorded.", "");
  } else {
    for (const concern of entries) {
      lines.push(
        ...concernBlock(concern, dispositions.get(concern.id), ctx),
        "",
      );
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderRemarkablesPage(records: readonly StepRecord[]): string {
  const lines = [
    "# Remarkables",
    "",
    "Kernel-written from records; read for context, never read back for routing.",
    "",
  ];
  const entries: string[] = [];
  for (const rec of records) {
    for (const text of rec.outcome?.remarkables ?? []) {
      entries.push(
        `- ${recordLabel(rec)} (seq ${rec.seq}, iteration ${rec.iteration}): ${oneLine(text)}`,
      );
    }
  }
  if (entries.length === 0) lines.push("- none recorded");
  else lines.push(...entries);
  return `${lines.join("\n")}\n`;
}

/** Writes the concern history folder from records; returns its absolute path. */
export async function writeConcernHistory(
  store: ArtifactStore,
  input: {
    records: readonly StepRecord[];
    tasks?: readonly TaskFile[];
    holds?: readonly ConcernHoldRef[];
    flows?: Readonly<Record<string, FlowDefinition>>;
  },
): Promise<string> {
  const sorted = sortedRecords(input.records);
  const tasks = input.tasks ?? [];
  const holds = input.holds ?? [];
  const { concerns, dispositions, aliases } = deriveConcerns(sorted, {
    tasks,
    holds,
    ...(input.flows ? { flows: input.flows } : {}),
  });
  const ctx = historyContext(sorted, tasks, holds, aliases);
  await store.writeFile(
    CONCERNS_REL,
    renderConcernHistoryPage(concerns, dispositions, ctx),
  );
  await store.writeFile(REMARKABLES_REL, renderRemarkablesPage(sorted));
  return store.pathOf({ area: "goal", rel: CONCERN_HISTORY_DIR });
}
