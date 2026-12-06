import type { Hold } from "./mailbox/types.js";
import {
  normalizeSlug,
  type PlanCheckConcern,
  type PlanCheckFollowUp,
} from "./types.js";
import {
  debtRegisterLine,
  formatOpenConcern,
  markedConcerns,
} from "./context-pack.js";
import { partitionDebts } from "./derive.js";
import type { StepRecord, TaskFile } from "./types.js";

/**
 * One checker report's findings about its concern entries: each names a brief
 * concern once, a `task` names a follow-up the same report carries, and a
 * `resolve` or `reopen` names no slug. Without a record tree the brief-id
 * check is skipped.
 */
export function concernFindings(
  entries: readonly PlanCheckConcern[],
  followUps: ReadonlySet<string>,
  knownConcernIds?: ReadonlySet<string>,
): string[] {
  const findings: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      findings.push(
        `concern ${entry.id} is named twice; one entry per concern`,
      );
    }
    seen.add(entry.id);
    if (knownConcernIds && !knownConcernIds.has(entry.id)) {
      findings.push(
        `concern id "${entry.id}" is not an open concern; name an id from the brief's concern list`,
      );
    }
    if (entry.action === "resolve" || entry.action === "reopen") {
      if (entry.slug) {
        findings.push(
          `concern ${entry.id} action ${entry.action} takes no slug; drop "${normalizeSlug(entry.slug)}"`,
        );
      }
      continue;
    }
    if (!entry.slug) {
      findings.push(
        `concern ${entry.id} action task needs the slug of a follow-up it relies on`,
      );
    } else if (!followUps.has(normalizeSlug(entry.slug))) {
      findings.push(
        `concern ${entry.id} names slug "${normalizeSlug(entry.slug)}" that no follow-up carries`,
      );
    }
  }
  return findings;
}

/**
 * Findings for a `new` follow-up's cited concern keys: each names a brief
 * concern. Without a record tree the check is skipped.
 */
export function citedConcernFindings(
  followUps: readonly PlanCheckFollowUp[],
  knownConcernIds?: ReadonlySet<string>,
): string[] {
  if (!knownConcernIds) return [];
  return followUps.flatMap((followUp) =>
    (followUp.concerns ?? [])
      .filter((id) => !knownConcernIds.has(id))
      .map(
        (id) =>
          `follow-up "${normalizeSlug(followUp.slug)}" cites concern id "${id}", which is not in the brief's concern list; cite an id from the brief's list`,
      ),
  );
}

/**
 * Every concern the checker judges, carrying the PM's mark, or `none`. A
 * folded or closed concern stays listed with its mark so the checker reviews
 * the PM's judgement instead of inheriting it.
 */
export function openConcernLines(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  holds: readonly Hold[],
): string {
  const marked = markedConcerns(records, { tasks, holds });
  const heldBy = new Map(
    holds
      .filter((hold) => hold.slugs.length > 0)
      .map((hold) => [hold.steer, hold.slugs]),
  );
  const debts = partitionDebts(records, undefined, tasks).open;
  const lines = [
    ...marked.map(({ concern, mark }) =>
      formatOpenConcern(concern, heldBy.get(concern.id) ?? [], mark),
    ),
    ...(debts.length > 0
      ? [
          "debt register (own one by citing its id in a task's `concerns:`, or close it with `debtClosed`):",
          ...debts.map(debtRegisterLine),
        ]
      : []),
  ];
  return lines.length > 0 ? lines.join("\n") : "none";
}

/**
 * The ids the checker may name: every id its brief lists. A folded or closed
 * concern is citable too, so the checker can reopen a PM mark or cite the key
 * on a `new` follow-up.
 */
export function briefConcernIds(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
): Set<string> {
  return new Set(
    markedConcerns(records, { tasks }).map(({ concern }) => concern.id),
  );
}
