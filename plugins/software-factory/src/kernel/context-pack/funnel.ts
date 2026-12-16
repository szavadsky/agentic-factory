/** The architect pack's open-view sections: survivors of the funnel. */

import { lastShownSeqs } from "../concern-architect-turn.js";
import { partitionDebts } from "../derive/debt.js";
import type { StepRecord, TaskFile } from "../types.js";
import { partitionConcerns } from "./misc.js";
import type { ConcernScope, ContextPackInput } from "./types.js";

/**
 * What reaches the architect: forwarded concerns and the open debt register.
 * Whatever the funnel handled below (a concern or debt an open task owns, a
 * concern the PM closed as stale) is omitted from both lists. A forwarded concern
 * an architect turn of the same audience already showed is omitted too, until a
 * raise with a later seq than that turn reopens it, so each evidence epoch is
 * brought once. Debts are unaffected.
 */
export function funnelSections(input: {
  concernRecords: readonly StepRecord[];
  debtRecords: readonly StepRecord[];
  tasks: readonly TaskFile[];
  scope: ConcernScope;
  planText: string;
}): Pick<ContextPackInput, "forwarded" | "debts"> {
  const concerns = partitionConcerns(input.concernRecords, {
    ...input.scope,
    tasks: input.tasks,
  });
  const shown = lastShownSeqs(input.concernRecords, input.scope.audience);
  const debts = partitionDebts(input.debtRecords, input.planText, input.tasks);
  return {
    forwarded: concerns.open.filter((concern) => {
      const seen = shown.get(concern.id);
      return (
        seen === undefined ||
        (concerns.derived.get(concern.id)?.lastSeq ?? 0) > seen
      );
    }),
    debts: debts.open,
  };
}
