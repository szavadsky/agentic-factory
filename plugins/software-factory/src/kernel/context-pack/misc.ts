/** Forwarded concerns: the pack and PM views over the one disposition derivation. */

import {
  deriveConcerns,
  type DerivedConcern,
} from "../concern-dispositions.js";
import type { ConcernDisposition } from "../concern-disposition-types.js";
import { decisionText } from "../concern-state.js";
import { separateHoldConcern } from "../mailbox/steer.js";
import type { FlowDefinition, StepRecord, TaskFile } from "../types.js";
import { epicByTask, visibleToPackAudience } from "./debt.js";
import type { ConcernScope, ForwardedConcern } from "./types.js";

/** The pack audience's filter: a subarchitect's concerns go upward only. */
function audienceFilter(scope: ConcernScope): (record: StepRecord) => boolean {
  const bySlug = epicByTask(scope.tasks ?? []);
  return (record) => {
    if (scope.audience === undefined) return true;
    return visibleToPackAudience(record, bySlug, scope.audience);
  };
}

function toForwarded(
  concern: DerivedConcern,
  refs?: readonly string[],
  disposition?: ConcernDisposition,
): ForwardedConcern {
  return {
    id: concern.id,
    source: concern.source,
    kind: concern.kind,
    text: concern.text,
    evidence: concern.evidence,
    occurrences: concern.occurrences,
    ...(refs ? { refs } : {}),
    ...(disposition?.kind === "architect" && disposition.reason
      ? { reason: disposition.reason }
      : {}),
    ...(concern.earlier ? { earlier: decisionText(concern.earlier) } : {}),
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

/**
 * The open queue an audience may read: every concern with no standing
 * disposition that closes it, whether or not a lower authority has judged
 * it yet. Deduplicated by identity (kind + normalized text, gate + test for
 * failing checks): the same concern raised every round is one line with a
 * count and its raisers. Legacy fyi entries and debt-kind concerns do not
 * travel here; the debt register owns debt. Disposed concerns never travel:
 * one answered by the checker, folded into an open task, closed by the PM,
 * mechanically closed by a merged owner or a green goal-head gate is
 * excluded. Legacy exits
 * (evidence-based ids, ingest ids, hold files) resolve to the same
 * identities. Without an audience, every record counts: the depth-1 pack's
 * single architect. The queue is not architect delivery: `funnelSections`
 * admits only explicit referrals from it; the rest stays pending for the
 * reviewer, PM or plan checker named by the funnel order.
 */
export function partitionConcerns(
  records: readonly StepRecord[],
  scope: ConcernScope = {},
): {
  open: ForwardedConcern[];
  derived: ReadonlyMap<string, DerivedConcern>;
  dispositions: ReadonlyMap<string, ConcernDisposition>;
} {
  const { concerns, dispositions, aliases } = deriveConcerns(records, {
    tasks: scope.tasks,
    holds: scope.holds,
    flows: scope.flows,
    includeRaise: audienceFilter(scope),
  });
  const refs = refsById(aliases);
  const open: ForwardedConcern[] = [];
  for (const concern of concerns.values()) {
    if (concern.kind === "debt" || concern.open === false) continue;
    const disposition = dispositions.get(concern.id);
    if (
      disposition?.kind === "task" ||
      disposition?.kind === "dismissed" ||
      disposition?.kind === "addressed"
    ) {
      continue;
    }
    open.push(toForwarded(concern, refs.get(concern.id), disposition));
  }
  return { open, derived: concerns, dispositions };
}

/** The open queue; see `partitionConcerns`. Architect delivery filters it in `funnelSections`. */
export function forwardedConcerns(
  records: readonly StepRecord[],
  scope: ConcernScope = {},
): ForwardedConcern[] {
  return partitionConcerns(records, scope).open;
}

/**
 * Every concern that still travels: no standing disposition, or a
 * follow-up/plan-checker/architect/duplicate disposition still open. Debt is
 * excluded; its register owns it. A closed hold retires the concern its name
 * carries. With an audience, only the concerns sent to that audience's
 * recipient travel.
 */
export function openConcerns(
  records: readonly StepRecord[],
  tasks?: readonly TaskFile[],
  holds?: ConcernScope["holds"],
  audience?: ConcernScope["audience"],
  flows?: Readonly<Record<string, FlowDefinition>>,
): ForwardedConcern[] {
  const scope: ConcernScope = {};
  if (tasks !== undefined) scope.tasks = tasks;
  if (holds !== undefined) scope.holds = holds;
  if (audience !== undefined) scope.audience = audience;
  if (flows !== undefined) scope.flows = flows;
  return forwardedConcerns(records, scope);
}

/**
 * The ids of every open concern, alias-closed: plus every reference (legacy
 * recorded, ingest, gate recorded) that resolves onto an open id, so a hold
 * named by an old reference still matches. A hold named by one is a live block
 * unless the PM closed it: a closed PM hold retires the concern its name
 * carries, so it is not open.
 */
export function openConcernIds(
  records: readonly StepRecord[],
  tasks?: readonly TaskFile[],
  holds?: ConcernScope["holds"],
  flows?: Readonly<Record<string, FlowDefinition>>,
): Set<string> {
  const ids = new Set(
    openConcerns(records, tasks, holds, undefined, flows).map(
      (concern) => concern.id,
    ),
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
