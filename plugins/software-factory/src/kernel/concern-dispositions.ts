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
 * with new evidence reopens them. A failing-check concern never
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
import { dispositionLeavesOpen, markAddressed } from "./concern-state.js";
import { epicByTask } from "./context-pack/debt.js";
import { DEFAULT_FLOWS } from "./derive-task-facts.js";
import { followUpReviewDrops } from "./follow-up-review-verdicts.js";
import { isCleanupUnresolved } from "./gate-predicates.js";
import { applyAgreedDismissals, reviewDismissals } from "./review-pushback.js";
import { TESTER_STEP } from "./tester-types.js";
import type {
  FlowDefinition,
  PlanCheckConcern,
  RecordedConcern,
  StepRecord,
  TaskFile,
} from "./types.js";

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

/** A merged checker's follow-up (or its base continuation) addresses the concern. */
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

/** One checker entry as a disposition for one resolved identity. */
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
    state.disposition = {
      id,
      kind: "dismissed",
      seq: rec.seq,
      reason: entry.reason,
    };
    state.holdClosed = true;
    state.agreementDismissed = false;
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

/** One record's checker entries as dispositions. */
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

/**
 * Folds: a task citation owns its concern. Open owner: disposition `task`.
 * Landed owner: mechanical close at the landing seq (addressed). A standing
 * `dismissed` or `architect` disposition is a terminal checker judgment
 * (dismiss/escalate, applied before folds) and is never overwritten to
 * `task` — that would lose the checker seq/reason, block once-delivery, or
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
      state.disposition?.kind === "architect" ||
      state.agreementDismissed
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
    const snapshot = new Set(
      state.facts.filter((f) => f.seq <= factSeq).map((f) => f.evidenceKey),
    );
    const reopenedByRaise = state.facts.some(
      (f) => f.seq > factSeq && !snapshot.has(f.evidenceKey),
    );
    const gateState = state.derived.gate !== undefined;
    if (!reopenedByRaise || gateState) {
      state.disposition = {
        id,
        kind: "addressed",
        seq: factSeq,
        factSeq,
        slug: landed.slug,
        mechanical: true,
      };
      state.addressedSnapshot = snapshot;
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
      state.disposition = {
        id,
        kind: "dismissed",
        seq: drop.seq,
        reason: `follow-up "${task.slug}" dropped by plan checker: ${drop.reason}`,
      };
      state.holdClosed = true;
      state.agreementDismissed = false;
    }
  }
}

/**
 * Concerns owned solely by follow-up tasks dropped by the plan checker close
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

/** PM holds: a closed hold dismisses; a bare pass hold sends it on. */
function applyHolds(
  states: Map<string, State>,
  holds: readonly ConcernHoldRef[],
  resolve: ResolveRef,
): void {
  for (const hold of holds) {
    for (const id of resolve(hold.steer)) {
      const state = states.get(id);
      if (!state) continue;
      if (hold.closed) {
        if (
          state.disposition?.kind === "addressed" ||
          state.disposition?.kind === "task"
        )
          continue;
        state.disposition = {
          id,
          kind: "dismissed",
          seq: state.derived.lastSeq,
          reason: hold.closed,
        };
        state.holdClosed = true;
        state.agreementDismissed = false;
      } else if (!state.disposition) {
        state.disposition = {
          id,
          kind: "architect",
          seq: state.derived.lastSeq,
        };
      }
    }
  }
}

/** A checker reopen after the last raise defeats a fold or a stale close. */
function applyCheckerReopens(states: Map<string, State>): void {
  for (const state of states.values()) {
    if (
      state.reopenedSeq !== undefined &&
      state.reopenedSeq > state.derived.lastSeq &&
      state.disposition &&
      (state.disposition.kind === "task" ||
        state.disposition.kind === "duplicate" ||
        (state.disposition.kind === "dismissed" &&
          (state.holdClosed || state.agreementDismissed)))
    ) {
      state.disposition = undefined;
      state.agreementDismissed = false;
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
    const flow = flows[task.flow] ?? DEFAULT_FLOWS[task.flow];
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
  const { permanent: dismissals, agreedAt } = reviewDismissals(
    sorted,
    buildFlowBySlug(tasks, opts.flows),
  );
  const dismissedNew = new Set<string>();
  for (const id of dismissals.keys())
    for (const hit of resolve(id)) dismissedNew.add(hit);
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
    if (!opts.includeRaise || opts.includeRaise(rec))
      applyOutcomeRaises(states, rec, dismissedNew);
    applyArchitectTurn(states, rec, sorted, bySlug);
    applyPlanCheckEntries(states, rec, resolve, reopenedAt);
    applyDebtClosedEntries(states, rec, resolve);
    applyAgreedDismissals(states, rec.seq, agreedAt, resolve);
  }
  applyFolds(states, tasks, resolve, landedAt, cancelled, droppedSlugs);
  applyFollowUpDrops(states, tasks, resolve, drops, cancelled);
  applyHolds(states, opts.holds ?? [], resolve);
  markFollowUpDuplicates([...states.values()], tasks);
  markSecondUpscopeChain([...states.values()], tasks, resolve);
  applyCheckerReopens(states);

  const concerns = new Map<string, DerivedConcern>();
  const dispositions = new Map<string, ConcernDisposition>();
  for (const state of states.values()) {
    concerns.set(state.derived.id, state.derived);
    if (state.disposition)
      dispositions.set(state.derived.id, state.disposition);
  }
  for (const [id, seq] of dismissals) {
    for (const hit of resolve(id)) {
      if (dispositions.has(hit)) continue;
      dispositions.set(hit, {
        id: hit,
        kind: "dismissed",
        seq,
        reason: "immaterial",
      });
    }
  }
  return { concerns, dispositions, aliases, reopenedAt };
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
