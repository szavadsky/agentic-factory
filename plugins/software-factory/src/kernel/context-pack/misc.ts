/** Forwarded concerns: the pack and PM views over the one disposition derivation. */

import {
  deriveConcerns,
  type DerivedConcern,
} from "../concern-dispositions.js";
import { separateHoldConcern } from "../separate-hold.js";
import type { StepRecord, TaskFile } from "../types.js";
import { epicByTask, visibleToAudience } from "./debt.js";
import type {
  ConcernScope,
  ForwardedConcern,
  HandledConcern,
  MarkedConcern,
} from "./types.js";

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

function toForwarded(
  concern: DerivedConcern,
  refs?: readonly string[],
): ForwardedConcern {
  return {
    id: concern.id,
    source: concern.source,
    calibration: concern.calibration,
    kind: concern.kind,
    text: concern.text,
    evidence: concern.evidence,
    occurrences: concern.occurrences,
    ...(refs ? { refs } : {}),
  };
}

/** Inverts the alias table: each resolved id maps to the references that name it. */
function refsById(
  aliases: ReadonlyMap<string, readonly string[]>,
): Map<string, string[]> {
  const refs = new Map<string, string[]>();
  for (const [reference, targets] of aliases) {
    for (const target of targets) {
      const known = refs.get(target);
      if (known) known.push(reference);
      else refs.set(target, [reference]);
    }
  }
  return refs;
}

/** When each non-dismissed concern was last raised; FYI entries never travel. Exported so a PM close stamps the raising record it covers. */
export function raisedAt(
  records: readonly StepRecord[],
  _dismissals?: unknown,
): Map<string, number> {
  const raised = new Map<string, number>();
  for (const concern of deriveConcerns(records).concerns.values()) {
    if (concern.kind === "forward" || concern.calibration === "fyi") continue;
    raised.set(concern.id, concern.lastSeq);
  }
  return raised;
}

/**
 * Splits the concerns an audience may read into the ones that reach the
 * architect and the ones handled below it. Deduplicated by identity
 * (kind + normalized text, gate + test for failing checks): the same
 * concern raised every round is one line with a count and its raisers; an
 * owner calibration outranks an architect one. FYI entries and debt-kind
 * concerns do not travel here; the debt register owns debt. A concern with
 * a standing disposition — answered by the checker, folded into an open
 * task, closed by the PM, mechanically closed by a merged owner or a
 * green goal-head gate — does not travel open; folds and stale closes
 * appear in `handled`. Legacy exits (evidence-based ids, ingest ids,
 * hold files) resolve to the same identities. Without an audience, every
 * record counts: the depth-1 pack's single architect.
 */
export function partitionConcerns(
  records: readonly StepRecord[],
  scope: ConcernScope = {},
): { open: ForwardedConcern[]; handled: HandledConcern[] } {
  const { concerns, dispositions, aliases } = deriveConcerns(records, {
    tasks: scope.tasks,
    holds: scope.holds,
    includeRaise: audienceFilter(scope),
  });
  const refs = refsById(aliases);
  const open: ForwardedConcern[] = [];
  const handled: HandledConcern[] = [];
  for (const concern of concerns.values()) {
    if (concern.kind === "debt" || concern.calibration === "fyi") continue;
    const disposition = dispositions.get(concern.id);
    if (disposition?.kind === "task") {
      handled.push({
        id: concern.id,
        text: concern.text,
        how: `folded into ${disposition.slug}`,
      });
    } else if (disposition?.kind === "dismissed") {
      handled.push({
        id: concern.id,
        text: concern.text,
        how: `closed as stale: ${disposition.reason}`,
      });
    } else if (disposition?.kind === "addressed") {
      continue;
    } else {
      open.push(toForwarded(concern, refs.get(concern.id)));
    }
  }
  return { open, handled };
}

/**
 * Every concern the checker judges: open and PM-handled alike, each carrying
 * the PM's mark. Addressed concerns are done and excluded, as are the
 * free-text `forward` lines, debt (the register owns it), FYI entries and
 * dismissed concerns.
 */
export function markedConcerns(
  records: readonly StepRecord[],
  scope: ConcernScope = {},
): MarkedConcern[] {
  const { concerns, dispositions, aliases } = deriveConcerns(records, {
    tasks: scope.tasks,
    holds: scope.holds,
    includeRaise: audienceFilter(scope),
  });
  const refs = refsById(aliases);
  const marked: MarkedConcern[] = [];
  for (const concern of concerns.values()) {
    if (
      concern.kind === "forward" ||
      concern.kind === "debt" ||
      concern.calibration === "fyi"
    )
      continue;
    const disposition = dispositions.get(concern.id);
    if (disposition?.kind === "addressed") continue;
    const forwarded = toForwarded(concern, refs.get(concern.id));
    if (disposition?.kind === "task") {
      marked.push({
        concern: forwarded,
        mark: `folded into ${disposition.slug}`,
      });
    } else if (disposition?.kind === "dismissed") {
      marked.push({
        concern: forwarded,
        mark: `closed as stale: ${disposition.reason}`,
      });
    } else {
      marked.push({ concern: forwarded, mark: undefined });
    }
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

/**
 * The ids of every open concern, alias-closed: plus every reference (legacy
 * recorded, ingest, gate recorded) that resolves onto an open id, so a hold
 * named by an old reference still matches. A hold named by one is a live block.
 */
export function openConcernIds(
  records: readonly StepRecord[],
  tasks?: readonly TaskFile[],
): Set<string> {
  const ids = new Set(
    openConcerns(records, tasks).map((concern) => concern.id),
  );
  const { aliases } = deriveConcerns(records);
  for (const [reference, targets] of aliases) {
    if (targets.some((target) => ids.has(target))) ids.add(reference);
  }
  return ids;
}

/**
 * The holds blocking each concern, keyed by concern id: a hold named by any
 * older reference renders under the concern it blocks.
 */
export function heldByConcern(
  concerns: readonly ForwardedConcern[],
  holds: readonly { steer: string; slugs: readonly string[] }[],
): Map<string, readonly string[]> {
  const byRef = new Map<string, readonly string[]>();
  for (const hold of holds) {
    if (hold.slugs.length === 0) continue;
    byRef.set(separateHoldConcern(hold.steer) ?? hold.steer, hold.slugs);
  }
  const held = new Map<string, readonly string[]>();
  for (const concern of concerns) {
    const slugs = new Set<string>();
    for (const ref of [concern.id, ...(concern.refs ?? [])]) {
      for (const slug of byRef.get(ref) ?? []) slugs.add(slug);
    }
    if (slugs.size > 0) held.set(concern.id, [...slugs]);
  }
  return held;
}
