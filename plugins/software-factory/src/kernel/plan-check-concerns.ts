import type { Hold } from "./mailbox/types.js";
import {
  normalizeSlug,
  type PlanCheckConcern,
  type PlanCheckFollowUp,
  type State,
} from "./types.js";
import {
  debtRegisterLine,
  formatOpenConcern,
  heldByConcern,
  partitionConcerns,
  recordsForAudience,
} from "./context-pack.js";
import { partitionDebts } from "./derive.js";
import type { TechLeadConcernBatch } from "./plan-check-types.js";
import { concernTurnBatch } from "./pm/holds.js";
import type { StepRecord, TaskFile } from "./types.js";

/**
 * One tech lead report's findings about its concern entries: each names a brief
 * concern once, a `task` names a follow-up the same report carries, and a
 * `resolve`, `reopen`, `dismiss` or `architect` names no slug. Without a
 * record tree the brief-id check is skipped.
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
        `concern id "${entry.id}" is not in the brief's concern list; name an id from the brief's list`,
      );
    }
    if (
      entry.action === "resolve" ||
      entry.action === "reopen" ||
      entry.action === "dismiss" ||
      entry.action === "architect"
    ) {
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
 * One batch selection for a tech lead audience (goal, or one epic): the open
 * concerns and debts `concernTurnBatch` takes (blocking first, then oldest,
 * at most `CONCERN_TURN_BATCH` items), plus the held-back remainder count.
 * `lines` and `ids` both come from this selection, so the brief the tech lead
 * reads and the ids its validator accepts cannot disagree. Held-back items
 * stay open and later checks list them. Without a state snapshot no raiser
 * blocks.
 */
export function techLeadConcernBatch(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  holds: readonly Hold[],
  epic?: string,
  state?: Pick<State, "tasks">,
): TechLeadConcernBatch {
  const audience =
    epic === undefined ? undefined : { kind: "epic" as const, epic };
  const { open: concerns, derived } = partitionConcerns(records, {
    tasks,
    holds,
    ...(audience ? { audience } : {}),
  });
  const debts = partitionDebts(
    audience ? recordsForAudience(records, tasks, audience) : records,
    undefined,
    tasks,
    holds,
  ).open;
  const batch = concernTurnBatch(
    concerns,
    debts,
    [],
    derived,
    state ?? { tasks: {} },
  );
  const heldBy = heldByConcern(batch.concerns, holds);
  const lines = [
    ...batch.concerns.map((concern) =>
      formatOpenConcern(concern, heldBy.get(concern.id) ?? []),
    ),
    ...(batch.debts.length > 0
      ? [
          "debt register (own one by citing its id in a task's `concerns:`, or close it with `debtClosed`):",
          ...batch.debts.map(debtRegisterLine),
        ]
      : []),
    ...(batch.remainder > 0
      ? [
          `… and ${batch.remainder} more open item(s) not listed in this brief; later checks list them (blocking first, then oldest)`,
        ]
      : []),
  ];
  return {
    concerns: batch.concerns,
    debts: batch.debts,
    remainder: batch.remainder,
    ids: new Set(batch.concerns.map((concern) => concern.id)),
    lines: lines.length > 0 ? lines.join("\n") : "none",
  };
}

/**
 * Only the items this tech lead must decide now, or `none`: one batch of the
 * audience's open concerns and debts, with the held-back remainder as a
 * count. Folded, closed, addressed and dismissed concerns are disposed and
 * leave the prompt; the pack and records keep them.
 */
export function openConcernLines(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  holds: readonly Hold[],
  epic?: string,
  state?: Pick<State, "tasks">,
): string {
  return techLeadConcernBatch(records, tasks, holds, epic, state).lines;
}

/**
 * The ids the tech lead may name: exactly the ids the brief lists, one batch
 * for its audience.
 */
export function briefConcernIds(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  holds: readonly Hold[] = [],
  epic?: string,
  state?: Pick<State, "tasks">,
): Set<string> {
  return techLeadConcernBatch(records, tasks, holds, epic, state).ids;
}
