/** Forwarded concerns: calibration, ownership and the funnel split. */

import type { ConcernKind } from "../../core/concern-types.js";
import { concernFingerprint, recordedConcernId } from "../../core/concerns.js";
import { indexDismissals, isConcernDismissed } from "../concern-dismissal.js";
import type { ConcernOwner, ConcernRaise } from "../concern-ownership-types.js";
import { ownedKeys } from "../concern-ownership.js";
import { baseContinuations } from "../derive/shared.js";
import type { StepRecord, TaskFile } from "../types.js";
import { epicByTask, visibleToAudience } from "./debt.js";
import type {
  ConcernScope,
  ForwardedConcern,
  HandledConcern,
  MarkedConcern,
} from "./types.js";

function calibrationRank(calibration: string): number {
  return calibration === "owner" ? 2 : calibration === "architect" ? 1 : 0;
}

/**
 * A forwarded `forward` string's identity. The kept fingerprint function hashes
 * the kind string; the kernel's kinds are the manifesto's four
 * (`debt|risk|uncertainty|choice`), so the stored v2 enum is only a type-level
 * stand-in here.
 */
function forwardFingerprint(text: string): string {
  return concernFingerprint({ kind: "forward" as ConcernKind, summary: text });
}

/** When each task slug last merged, by slug. */
function mergedAt(records: readonly StepRecord[]): Map<string, number> {
  const merged = new Map<string, number>();
  for (const rec of records) {
    if (rec.step !== "merge" || !rec.ok || !rec.slug) continue;
    merged.set(rec.slug, Math.max(merged.get(rec.slug) ?? -1, rec.seq));
  }
  return merged;
}

/** When each non-dismissed concern was last raised; FYI entries never travel. Exported so a PM close stamps the raising record it covers. */
export function raisedAt(
  records: readonly StepRecord[],
  dismissals: ReturnType<typeof indexDismissals>,
): Map<string, number> {
  const raised = new Map<string, number>();
  for (const rec of records) {
    for (const concern of rec.outcome?.concerns ?? []) {
      if (concern.calibration === "fyi") continue;
      if (isConcernDismissed(dismissals, rec, concern)) continue;
      raised.set(recordedConcernId(concern), rec.seq);
    }
  }
  return raised;
}

/**
 * Latest verified merge sequence for `slug` or any task continuing it
 * transitively through `base`, strictly after `afterSeq`.
 */
function followUpMergeSeq(
  slug: string,
  afterSeq: number,
  merged: ReadonlyMap<string, number>,
  continuations: ReadonlyMap<string, readonly string[]>,
): number | undefined {
  let latest: number | undefined;
  const pending = [slug];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    const seq = merged.get(current);
    if (seq !== undefined && seq > afterSeq) {
      latest = latest === undefined ? seq : Math.max(latest, seq);
    }
    for (const next of continuations.get(current) ?? []) {
      pending.push(next);
    }
  }
  return latest;
}

/**
 * When each concern was last answered: a checker's own check (`resolve`), or the merge of
 * the follow-up task it named (or its `base:` continuation). An answer names a
 * concern once, so the first record wins; a later answer only moves the
 * position forward.
 */
function answeredAt(
  records: readonly StepRecord[],
  merged: ReadonlyMap<string, number>,
  continuations: ReadonlyMap<string, readonly string[]>,
): Map<string, number> {
  const answered = new Map<string, number>();
  for (const rec of records) {
    for (const entry of rec.outcome?.planCheck?.concerns ?? []) {
      if (entry.action === "reopen") continue;
      const seq =
        entry.action === "resolve"
          ? rec.seq
          : entry.slug
            ? followUpMergeSeq(entry.slug, rec.seq, merged, continuations)
            : undefined;
      if (seq === undefined) continue;
      answered.set(entry.id, Math.max(answered.get(entry.id) ?? -1, seq));
    }
  }
  return answered;
}

/**
 * The concerns a checker answered: raised before the answer, never after it,
 * so a later raise of the same id is open again.
 */
function resolvedConcernIds(
  records: readonly StepRecord[],
  dismissals: ReturnType<typeof indexDismissals>,
  tasks: readonly TaskFile[] = [],
): Set<string> {
  const raised = raisedAt(records, dismissals);
  const answered = answeredAt(
    records,
    mergedAt(records),
    baseContinuations(tasks),
  );
  return new Set(
    [...answered.entries()]
      .filter(([id, seq]) => seq > (raised.get(id) ?? -1))
      .map(([id]) => id),
  );
}

/** When the checker last reopened each concern: a `reopen` entry's own record. A reopen after the last raise defeats a PM fold or close, so the concern travels again. */
function reopenedAt(records: readonly StepRecord[]): Map<string, number> {
  const reopened = new Map<string, number>();
  for (const rec of records) {
    for (const entry of rec.outcome?.planCheck?.concerns ?? []) {
      if (entry.action !== "reopen") continue;
      reopened.set(entry.id, Math.max(reopened.get(entry.id) ?? -1, rec.seq));
    }
  }
  return reopened;
}

/** The pack audience's filter: a subarchitect's concerns go upward only. */
function audienceFilter(scope: ConcernScope): (record: StepRecord) => boolean {
  const bySlug = epicByTask(scope.tasks ?? []);
  return (record) => {
    if (scope.audience === undefined) return true;
    // A subarchitect's concerns are its brief upward, never its own input.
    if (scope.audience.kind === "epic" && record.step === "subarchitect")
      return false;
    return visibleToAudience(record, bySlug, scope.audience);
  };
}

/** Folds one concern into the deduplicated set, the higher calibration winning. */
function addForwarded(
  byFingerprint: Map<string, ForwardedConcern>,
  concern: ForwardedConcern,
): void {
  const existing = byFingerprint.get(concern.id);
  if (!existing) {
    byFingerprint.set(concern.id, { ...concern, occurrences: 1 });
    return;
  }
  existing.occurrences = (existing.occurrences ?? 1) + 1;
  if (
    calibrationRank(concern.calibration) >=
    calibrationRank(existing.calibration)
  ) {
    existing.calibration = concern.calibration;
    existing.kind = concern.kind;
    existing.text = concern.text;
    existing.evidence = concern.evidence;
  }
  existing.source = concern.source;
}

/** Every record that raised each non-FYI, non-dismissed concern, by identity. */
function concernRaises(
  records: readonly StepRecord[],
  dismissals: ReturnType<typeof indexDismissals>,
): (key: string) => ConcernRaise[] {
  const byId = new Map<string, ConcernRaise[]>();
  for (const rec of records) {
    for (const concern of rec.outcome?.concerns ?? []) {
      if (concern.calibration === "fyi") continue;
      if (isConcernDismissed(dismissals, rec, concern)) continue;
      const id = recordedConcernId(concern);
      byId.set(id, [...(byId.get(id) ?? []), { slug: rec.slug, seq: rec.seq }]);
    }
  }
  return (key) => byId.get(key) ?? [];
}

/**
 * Splits the concerns an audience may read into the ones that reach the
 * architect and the ones handled below it. Deduplicated by the kept concern
 * fingerprint: the same text raised every round is one line with a count; an
 * owner calibration outranks an architect one. FYI entries and debt-kind
 * concerns do not travel here; the debt register owns debt. A concern a
 * checker answered, or whose follow-up task merged after it was raised, does
 * not travel either. A concern an open task owns, or the PM closed as stale
 * with a `closed` hold, is handled below: it leaves the open set and appears
 * in `handled`. A close covers only raises up to its `closedSeq` watermark, so
 * an identical later raise reopens; a close without one predates the keying
 * and covers every raise. A checker `reopen` after the last raise defeats a
 * fold or close. Without an audience, every record counts: the depth-1 pack's
 * single architect.
 */
/** One PM close: its reason and the raising-record watermark it covers. */
interface CloseEntry {
  reason: string;
  seq: number | undefined;
}
/** Every input the concern classifiers read. */
interface GatheredConcerns {
  byFingerprint: Map<string, ForwardedConcern>;
  maxRaise: Map<string, number>;
  owned: Map<string, ConcernOwner>;
  closed: Map<string, CloseEntry>;
  reopened: Map<string, number>;
}
function gatheredConcerns(
  records: readonly StepRecord[],
  scope: ConcernScope,
): GatheredConcerns {
  const visible = audienceFilter(scope);
  const dismissals = indexDismissals(records);
  const resolved = resolvedConcernIds(records, dismissals, scope.tasks);
  const byFingerprint = new Map<string, ForwardedConcern>();
  const maxRaise = new Map<string, number>();
  for (const rec of records) {
    if (!rec.outcome || !visible(rec)) continue;
    for (const concern of recordConcerns(rec, dismissals)) {
      maxRaise.set(
        concern.id,
        Math.max(maxRaise.get(concern.id) ?? -1, rec.seq),
      );
      if (!resolved.has(concern.id)) addForwarded(byFingerprint, concern);
    }
  }
  const owned = ownedKeys(
    records,
    scope.tasks ?? [],
    concernRaises(records, dismissals),
  );
  const closed = new Map(
    (scope.holds ?? []).flatMap((hold) =>
      hold.closed
        ? [[hold.steer, { reason: hold.closed, seq: hold.closedSeq }] as const]
        : [],
    ),
  );
  return {
    byFingerprint,
    maxRaise,
    owned,
    closed,
    reopened: reopenedAt(records),
  };
}

/**
 * Whether a PM close still stands: it covers raises up to its watermark, and
 * no checker reopen names it after that. A close without a watermark predates
 * the keying and covers every raise, but any reopen defeats it.
 */
function closeApplies(
  entry: CloseEntry,
  raiseSeq: number,
  reopenSeq: number | undefined,
): boolean {
  if (raiseSeq > (entry.seq ?? Number.POSITIVE_INFINITY)) return false;
  return !(reopenSeq !== undefined && reopenSeq > (entry.seq ?? -1));
}

export function partitionConcerns(
  records: readonly StepRecord[],
  scope: ConcernScope = {},
): { open: ForwardedConcern[]; handled: HandledConcern[] } {
  const { byFingerprint, maxRaise, owned, closed, reopened } = gatheredConcerns(
    records,
    scope,
  );
  const open: ForwardedConcern[] = [];
  const handled: HandledConcern[] = [];
  for (const concern of byFingerprint.values()) {
    const reopenSeq = reopened.get(concern.id);
    const raiseSeq = maxRaise.get(concern.id) ?? -1;
    if (reopenSeq !== undefined && reopenSeq > raiseSeq) {
      open.push(concern);
      continue;
    }
    const owner = owned.get(concern.id);
    if (owner) {
      if (owner.open) {
        handled.push({
          id: concern.id,
          text: concern.text,
          how: `folded into ${owner.slug}`,
        });
      }
      continue;
    }
    const entry = closed.get(concern.id);
    if (entry && closeApplies(entry, raiseSeq, reopenSeq)) {
      handled.push({
        id: concern.id,
        text: concern.text,
        how: `closed as stale: ${entry.reason}`,
      });
    } else open.push(concern);
  }
  return { open, handled };
}

/**
 * Every concern the checker judges: open and PM-handled alike, each carrying
 * the PM's mark. Checker-answered concerns are done and excluded, as are the
 * free-text `forward` lines, debt (the register owns it), FYI entries and
 * dismissed concerns.
 */
export function markedConcerns(
  records: readonly StepRecord[],
  scope: ConcernScope = {},
): MarkedConcern[] {
  const { byFingerprint, maxRaise, owned, closed, reopened } = gatheredConcerns(
    records,
    scope,
  );
  const marked: MarkedConcern[] = [];
  for (const concern of byFingerprint.values()) {
    if (concern.kind === "forward") continue;
    const reopenSeq = reopened.get(concern.id);
    const raiseSeq = maxRaise.get(concern.id) ?? -1;
    if (reopenSeq !== undefined && reopenSeq > raiseSeq) {
      marked.push({ concern, mark: undefined });
      continue;
    }
    const owner = owned.get(concern.id);
    if (owner?.open) {
      marked.push({ concern, mark: `folded into ${owner.slug}` });
      continue;
    }
    if (owner) continue;
    const entry = closed.get(concern.id);
    marked.push({
      concern,
      mark:
        entry && closeApplies(entry, raiseSeq, reopenSeq)
          ? `closed as stale: ${entry.reason}`
          : undefined,
    });
  }
  return marked;
}

/** The concerns that reach the architect; see `partitionConcerns`. */
export function forwardedConcerns(
  records: readonly StepRecord[],
  scope: ConcernScope = {},
): ForwardedConcern[] {
  return partitionConcerns(records, scope).open;
}

/**
 * One record's concerns and forward lines as they travel: non-FYI, non-debt
 * non-dismissed concerns keep their kind, a forwarded remark travels as its
 * own `forward` entry. The debt register, not this section, lists debt-kind
 * concerns.
 */
function recordConcerns(
  rec: StepRecord,
  dismissals: ReturnType<typeof indexDismissals>,
): ForwardedConcern[] {
  if (!rec.outcome) return [];
  const source = `${rec.slug ?? rec.architect ?? "goal"} ${rec.step} r${rec.round}`;
  const concerns = rec.outcome.concerns
    .filter(
      (concern) =>
        concern.calibration !== "fyi" &&
        concern.kind !== "debt" &&
        !isConcernDismissed(dismissals, rec, concern),
    )
    .map((concern) => ({
      id: recordedConcernId(concern),
      source,
      calibration: concern.calibration,
      kind: concern.kind,
      text: concern.text,
      evidence: concern.evidence,
    }));
  const forwards = rec.outcome.forward.map((text) => ({
    id: forwardFingerprint(text),
    source,
    calibration: "architect",
    kind: "forward",
    text,
  }));
  return [...concerns, ...forwards];
}

/**
 * Every open concern, deduplicated by identity: the forwarded set without the
 * free-text `forward` lines, which are remarks, not concerns the PM judges,
 * and without debt, which its register owns. A hold with `closed` retires
 * the concern its name carries.
 */
export function openConcerns(
  records: readonly StepRecord[],
  tasks?: readonly TaskFile[],
  holds?: ConcernScope["holds"],
): ForwardedConcern[] {
  const scope: ConcernScope = {};
  if (tasks !== undefined) scope.tasks = tasks;
  if (holds !== undefined) scope.holds = holds;
  return forwardedConcerns(records, scope).filter(
    (concern) => concern.kind !== "forward",
  );
}

/** The ids of every open concern: a hold named by one is a live block. */
export function openConcernIds(
  records: readonly StepRecord[],
  tasks?: readonly TaskFile[],
): Set<string> {
  return new Set(openConcerns(records, tasks).map((concern) => concern.id));
}
