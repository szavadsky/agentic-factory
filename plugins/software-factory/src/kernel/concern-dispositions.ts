/**
 * Concern identity and dispositions: the one derivation every view reads.
 *
 * Identity is kind + normalized text (evidence and raiser never form it);
 * failing-check concerns key on gate + test identity instead.
 *
 * One disposition stands per identity, from the record stream plus task
 * citations and PM hold files (the legacy exits). Mechanical closes rest
 * only on recorded facts: owning task merged, follow-up merged, or failing
 * gate green on a tester run. An architect turn also addresses the non-debt, non-gate
 * concerns its pack showed (see applyArchitectTurn); a later raise
 * with new evidence reopens them. Every decided concern, addressed or
 * dismissed, stays in the derivation with its evidence; `concern-state.ts`
 * states which later raise reopens it. A failing-check concern never
 * exits at an architect turn. Legacy ids from older versions resolve to the
 * new identity, so a HEAD-written store does not resurface disposed concerns.
 */

import { applyArchitectTurn } from "./concern-architect-turn.js";
import type {
  ConcernDerivation,
  ConcernDisposition,
  ConcernHoldRef,
  DeriveConcernOptions,
  DerivedConcern,
  State,
  UndisposedConcern,
} from "./concern-disposition-types.js";
import { applyHolds } from "./concern-hold-decisions.js";
import {
  buildConcernAliases,
  concernIdentitiesForRecord,
  continuationClosures,
  markFollowUpDuplicates,
  markSecondUpscopeChain,
  resolveConcernRef,
  taskLandedMaps,
} from "./concern-identities.js";
import { applyOutcomeRaises } from "./concern-raises.js";
import {
  decideAt,
  dispositionLeavesOpen,
  markAddressed,
  markDismissed,
} from "./concern-state.js";
import { epicByTask } from "./context-pack/debt.js";
import { isCompletedExecutionReview } from "./execution-review-records.js";
import { followUpReviewDrops } from "./follow-up-review-verdicts.js";
import { isCleanupUnresolved } from "./gate-predicates.js";
import { applyReviewDismissals, reviewDismissals } from "./review-pushback.js";
import { TESTER_STEP } from "./tester-types.js";
import type {
  FlowDefinition,
  PlanCheckConcern,
  RecordedConcern,
  StepRecord,
  TaskFile,
} from "./types.js";
import { normalizeSlug } from "./types.js";

export type {
  ConcernDerivation,
  ConcernHoldRef,
  DeriveConcernOptions,
  DerivedConcern,
  UndisposedConcern,
} from "./concern-disposition-types.js";
export {
  concernIdentitiesForRecord,
  gateConcernIdentity,
} from "./concern-identities.js";

/** A green tester (goal-head) run mechanically addresses its red gate identities. */
function applyTesterGreen(states: Map<string, State>, rec: StepRecord): void {
  if (rec.step !== TESTER_STEP) return;
  for (const check of rec.checks ?? []) {
    // A passing cleanup-unresolved check must not clear the gate identity.
    if (!check.ok || check.skipped || isCleanupUnresolved(check)) continue;
    for (const state of states.values()) {
      if (state.derived.gate === check.name && state.derived.lastSeq < rec.seq)
        markAddressed(state, rec.seq, { mechanical: true });
    }
  }
}

/** A merged tech lead's follow-up (or its base continuation) addresses the concern. */
function applyFollowUpMerge(
  states: Map<string, State>,
  rec: StepRecord,
  closures: ReadonlyMap<string, Set<string>>,
): void {
  if ((rec.step !== "merge" && rec.step !== "finish") || !rec.ok || !rec.slug)
    return;
  for (const state of states.values()) {
    if (
      state.followUpSlug &&
      state.followUpSeq !== undefined &&
      rec.seq > state.followUpSeq &&
      (rec.slug === state.followUpSlug ||
        closures.get(state.followUpSlug)?.has(rec.slug))
    )
      markAddressed(state, rec.seq, { mechanical: true, slug: rec.slug });
  }
}

type ResolveRef = (ref: string) => string[];

/** One tech lead entry as a disposition for one resolved identity. */
function applyPlanCheckEntry(
  state: State,
  rec: StepRecord,
  id: string,
  entry: PlanCheckConcern,
  reopenedAt: Map<string, number>,
): void {
  if (entry.action === "resolve") {
    markAddressed(state, rec.seq, { reason: entry.reason });
  } else if (entry.action === "reopen") {
    state.reopenedSeq = rec.seq;
    reopenedAt.set(id, Math.max(reopenedAt.get(id) ?? -1, rec.seq));
  } else if (entry.action === "dismiss") {
    markDismissed(state, rec.seq, entry.reason);
  } else if (entry.action === "architect") {
    state.disposition = {
      id,
      kind: "architect",
      seq: rec.seq,
      reason: entry.reason,
    };
  } else if (entry.slug) {
    state.followUpSlug = entry.slug;
    state.followUpSeq = rec.seq;
    state.disposition = {
      id,
      kind: "follow-up",
      seq: rec.seq,
      slug: entry.slug,
      reason: entry.reason,
    };
  }
}

/** One record's tech lead entries as dispositions. */
function applyPlanCheckEntries(
  states: Map<string, State>,
  rec: StepRecord,
  resolve: ResolveRef,
  reopenedAt: Map<string, number>,
): void {
  const outcome = rec.outcome;
  if (!outcome) return;
  for (const entry of outcome.planCheck?.concerns ?? []) {
    for (const id of resolve(entry.id)) {
      const state = states.get(id);
      if (!state || state.derived.kind === "debt") continue;
      applyPlanCheckEntry(state, rec, id, entry, reopenedAt);
    }
  }
}

/** One execution review entry as a disposition for one resolved identity. */
function applyExecutionReviewEntry(
  state: State,
  rec: StepRecord,
  id: string,
  entry: NonNullable<
    NonNullable<
      NonNullable<StepRecord["outcome"]>["executionReview"]
    >["concerns"]
  >[number],
): void {
  if (entry.action === "resolve") {
    markAddressed(state, rec.seq, { reason: entry.reason });
  } else if (entry.action === "dismiss") {
    markDismissed(state, rec.seq, entry.reason);
  } else if (entry.action === "architect") {
    state.disposition = {
      id,
      kind: "architect",
      seq: rec.seq,
      reason: entry.reason,
    };
  } else if (entry.action === "task" && entry.slug) {
    state.followUpSlug = normalizeSlug(entry.slug);
    state.followUpSeq = rec.seq;
    state.disposition = {
      id,
      kind: "follow-up",
      seq: rec.seq,
      slug: state.followUpSlug,
      reason: entry.reason,
    };
  }
}

/** One record's execution review entries as dispositions. */
function applyExecutionReviewEntries(
  states: Map<string, State>,
  rec: StepRecord,
  resolve: ResolveRef,
): void {
  if (!isCompletedExecutionReview(rec)) return;
  for (const entry of rec.outcome?.executionReview?.concerns ?? []) {
    for (const id of resolve(entry.id)) {
      const state = states.get(id);
      if (!state || state.derived.kind === "debt") continue;
      applyExecutionReviewEntry(state, rec, id, entry);
    }
  }
}

/** One record's debt closures as dispositions. */
function applyDebtClosedEntries(
  states: Map<string, State>,
  rec: StepRecord,
  resolve: ResolveRef,
): void {
  const outcome = rec.outcome;
  if (!outcome) return;
  for (const entry of outcome.debtClosed ?? []) {
    for (const id of resolve(entry.id)) {
      const state = states.get(id);
      if (state) markAddressed(state, rec.seq, { reason: entry.reason });
    }
  }
}

/** One record's concern dismissals as dispositions. */
function applyConcernDismissals(
  states: Map<string, State>,
  rec: StepRecord,
  resolve: ResolveRef,
): void {
  const outcome = rec.outcome;
  if (!outcome) return;
  for (const entry of outcome.concernDismissals ?? []) {
    for (const id of resolve(entry.id)) {
      const state = states.get(id);
      if (!state || state.derived.kind === "debt") continue;
      if (state.disposition?.kind === "addressed") continue;
      markDismissed(state, rec.seq, entry.reason);
    }
  }
}

/**
 * Folds: a task citation owns its concern. Open owner: disposition `task`.
 * Landed owner: mechanical close at the landing seq (addressed). A standing
 * `dismissed` or `architect` disposition is a terminal tech lead judgment
 * (dismiss/escalate, applied before folds) and is never overwritten to
 * `task` — that would lose the tech lead seq/reason, block once-delivery, or
 * reopen a dismissal.
 */
function applyFolds(
  states: Map<string, State>,
  tasks: readonly TaskFile[],
  resolve: ResolveRef,
  landedAt: ReadonlyMap<string, number>,
  cancelled: ReadonlySet<string>,
  dropped: ReadonlySet<string>,
): void {
  const owners = new Map<string, { slug: string; landed?: number }[]>();
  for (const task of tasks) {
    if (cancelled.has(task.slug) || dropped.has(task.slug)) continue;
    const landed = landedAt.get(task.slug);
    for (const cite of task.concerns ?? [])
      for (const id of resolve(cite)) {
        const list = owners.get(id) ?? [];
        list.push({ slug: task.slug, landed });
        owners.set(id, list);
      }
  }
  for (const [id, candidates] of owners) {
    const state = states.get(id);
    if (
      !state ||
      state.disposition?.kind === "addressed" ||
      state.disposition?.kind === "dismissed" ||
      state.disposition?.kind === "architect"
    )
      continue;
    const open = candidates.find((c) => c.landed === undefined);
    if (open) {
      state.disposition = {
        id,
        kind: "task",
        seq: state.derived.lastSeq,
        slug: open.slug,
      };
      continue;
    }
    const landed = candidates.reduce((best, c) =>
      (c.landed ?? -1) > (best.landed ?? -1) ? c : best,
    );
    const factSeq = landed.landed!;
    // A failing check stays closed by its landed owner until a green run or a
    // later recorded re-raise says otherwise.
    const gate = state.derived.gate !== undefined;
    const closed = decideAt(
      state,
      {
        id,
        kind: "addressed",
        seq: factSeq,
        factSeq,
        slug: landed.slug,
        mechanical: true,
      },
      (fact) => gate || fact.seq <= factSeq,
    );
    if (closed) {
      state.followUpSlug = undefined;
      state.followUpSeq = undefined;
    }
  }
}

function collectActiveCitations(
  tasks: readonly TaskFile[],
  resolve: ResolveRef,
  excluded: (slug: string) => boolean,
): Set<string> {
  const cited = new Set<string>();
  for (const task of tasks) {
    if (excluded(task.slug)) continue;
    for (const cite of task.concerns ?? []) {
      for (const id of resolve(cite)) cited.add(id);
    }
  }
  return cited;
}

function dismissDroppedTaskConcerns(
  states: Map<string, State>,
  task: TaskFile,
  drop: { seq: number; reason: string },
  resolve: ResolveRef,
  activeCited: ReadonlySet<string>,
): void {
  for (const cite of task.concerns ?? []) {
    for (const id of resolve(cite)) {
      if (activeCited.has(id)) continue;
      const state = states.get(id);
      if (!state || state.derived.kind === "debt") continue;
      if (
        state.disposition?.kind === "addressed" ||
        state.disposition?.kind === "architect"
      )
        continue;
      decideAt(
        state,
        {
          id,
          kind: "dismissed",
          seq: drop.seq,
          reason: `follow-up "${task.slug}" dropped by tech lead: ${drop.reason}`,
        },
        (fact) => fact.seq <= drop.seq,
      );
    }
  }
}

/**
 * Concerns owned solely by follow-up tasks dropped by the tech lead close
 * as `dismissed` at the drop record's seq. If another non-cancelled,
 * non-dropped task still cites the concern, that task keeps owning it.
 */
function applyFollowUpDrops(
  states: Map<string, State>,
  tasks: readonly TaskFile[],
  resolve: ResolveRef,
  drops: ReadonlyMap<string, { seq: number; reason: string }>,
  cancelled: ReadonlySet<string>,
): void {
  if (drops.size === 0) return;
  const activeCited = collectActiveCitations(
    tasks,
    resolve,
    (slug) => cancelled.has(slug) || drops.has(slug),
  );
  for (const task of tasks) {
    const drop = drops.get(task.slug);
    if (drop)
      dismissDroppedTaskConcerns(states, task, drop, resolve, activeCited);
  }
}

/** A tech lead reopen after the last raise defeats a fold or a stale close. */
function applyTechLeadReopens(states: Map<string, State>): void {
  for (const state of states.values()) {
    if (
      state.reopenedSeq !== undefined &&
      state.reopenedSeq > state.derived.lastSeq &&
      state.disposition &&
      (state.disposition.kind === "task" ||
        state.disposition.kind === "duplicate" ||
        state.disposition.kind === "dismissed")
    ) {
      state.disposition = undefined;
    }
  }
}

function buildFlowBySlug(
  tasks: readonly TaskFile[],
  flows?: Readonly<Record<string, FlowDefinition>>,
): ReadonlyMap<string, FlowDefinition> | undefined {
  if (!flows || tasks.length === 0) return undefined;
  const bySlug = new Map<string, FlowDefinition>();
  for (const task of tasks) {
    const flow = flows[task.flow];
    if (flow) bySlug.set(task.slug, flow);
  }
  return bySlug;
}

/** Derives every concern identity, its raises and its one disposition. */
export function deriveConcerns(
  records: readonly StepRecord[],
  opts: DeriveConcernOptions = {},
): ConcernDerivation {
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  const aliases = buildConcernAliases(sorted);
  const resolve: ResolveRef = (ref) => resolveConcernRef(aliases, ref);
  const tasks = opts.tasks ?? [];
  const dismissals = reviewDismissals(
    sorted,
    buildFlowBySlug(tasks, opts.flows),
  );
  const bySlug = epicByTask(tasks);
  const closures = continuationClosures(tasks);
  const { landedAt, cancelled } = taskLandedMaps(sorted);
  const drops = followUpReviewDrops(sorted);
  const droppedSlugs = new Set(drops.keys());
  const states = new Map<string, State>();
  const reopenedAt = new Map<string, number>();

  for (const rec of sorted) {
    applyTesterGreen(states, rec);
    applyFollowUpMerge(states, rec, closures);
    if (!rec.outcome) continue;
    const visible = !opts.includeRaise || opts.includeRaise(rec);
    applyOutcomeRaises(states, rec, visible);
    applyArchitectTurn(states, rec, sorted, bySlug);
    applyPlanCheckEntries(states, rec, resolve, reopenedAt);
    applyExecutionReviewEntries(states, rec, resolve);
    applyDebtClosedEntries(states, rec, resolve);
    applyConcernDismissals(states, rec, resolve);
    applyReviewDismissals(
      states,
      rec,
      dismissals.get(rec.seq) ?? [],
      resolve,
      visible,
    );
  }
  applyFolds(states, tasks, resolve, landedAt, cancelled, droppedSlugs);
  applyFollowUpDrops(states, tasks, resolve, drops, cancelled);
  const overtakenCloses = applyHolds(states, opts.holds ?? [], resolve, sorted);
  markFollowUpDuplicates([...states.values()], tasks);
  markSecondUpscopeChain([...states.values()], tasks, resolve);
  applyTechLeadReopens(states);

  const concerns = new Map<string, DerivedConcern>();
  const dispositions = new Map<string, ConcernDisposition>();
  for (const state of states.values()) {
    // No raise inside the audience: decided here, but not part of this view.
    if (state.derived.occurrences > 0)
      concerns.set(state.derived.id, state.derived);
    if (state.disposition)
      dispositions.set(state.derived.id, state.disposition);
  }
  return { concerns, dispositions, aliases, reopenedAt, overtakenCloses };
}

/** Whether the shared derivation dismissed this concern, its own mark included. */
export function isConcernDismissed(
  dispositions: ReadonlyMap<string, ConcernDisposition>,
  rec: StepRecord,
  concern: RecordedConcern,
): boolean {
  if (concern.dismiss === "immaterial") return true;
  return concernIdentitiesForRecord(rec, concern).some(
    (id) => dispositions.get(id)?.kind === "dismissed",
  );
}

/**
 * The one undisposed view: distinct identities with no standing disposition.
 * Remarkables live in `outcome.remarkables` and never enter this view;
 * legacy `fyi` entries are never open.
 */
export function undisposedConcerns(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[] = [],
  holds: readonly ConcernHoldRef[] = [],
  flows?: Readonly<Record<string, FlowDefinition>>,
): UndisposedConcern[] {
  const { concerns, dispositions } = deriveConcerns(records, {
    tasks,
    holds,
    flows,
  });
  return [...concerns.values()]
    .filter(
      (concern) =>
        concern.open !== false &&
        dispositionLeavesOpen(dispositions.get(concern.id)),
    )
    .map((concern) => ({
      id: concern.id,
      kind: concern.kind,
      text: concern.text,
      evidence: concern.evidence,
      source: concern.source,
      occurrences: concern.occurrences,
      raisers: concern.raisers,
    }));
}
