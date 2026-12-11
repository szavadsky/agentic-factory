import type { Hold } from "./mailbox/types.js";
import {
  normalizeSlug,
  type PlanCheckConcern,
  type PlanCheckFollowUp,
} from "./types.js";
import {
  debtRegisterLine,
  formatOpenConcern,
  heldByConcern,
  openConcerns,
  recordsForAudience,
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
 * Only the items this checker must decide now, or `none`. Folded, closed,
 * addressed and dismissed concerns are disposed and leave the prompt; the
 * pack and records keep them.
 */
export function openConcernLines(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  holds: readonly Hold[],
  epic?: string,
): string {
  const audience =
    epic === undefined ? undefined : { kind: "epic" as const, epic };
  const concerns = openConcerns(records, tasks, holds, audience);
  const heldBy = heldByConcern(concerns, holds);
  const debts = partitionDebts(
    audience ? recordsForAudience(records, tasks, audience) : records,
    undefined,
    tasks,
  ).open;
  const lines = [
    ...concerns.map((concern) =>
      formatOpenConcern(concern, heldBy.get(concern.id) ?? []),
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
 * The ids the checker may name: exactly the ids the brief lists, the open
 * concerns for its audience.
 */
export function briefConcernIds(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  holds: readonly Hold[] = [],
  epic?: string,
): Set<string> {
  return new Set(
    openConcerns(
      records,
      tasks,
      holds,
      epic === undefined ? undefined : { kind: "epic" as const, epic },
    ).map((concern) => concern.id),
  );
}
