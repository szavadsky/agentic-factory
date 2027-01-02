/** The architect pack's open-view sections: survivors of the funnel. */

import { lastShownSeqs } from "../concern-architect-turn.js";
import { partitionDebts } from "../derive/debt.js";
import type { StepRecord, TaskFile } from "../types.js";
import { partitionConcerns } from "./misc.js";
import type { ConcernScope, ContextPackInput } from "./types.js";

/**
 * What reaches the architect: explicitly referred concerns and the open
 * debt register. A referral is a standing disposition that sends the
 * concern upward past the PM: only an `architect` disposition (the PM's
 * forward or block hold, or the plan checker's explicit `architect`
 * entry) forwards. A `plan-checker` disposition does not forward: it
 * stays below pending checker judgment, and a missing or failed judgment
 * never delivers it. A subarchitect's report is the referral for its own
 * concerns: raised by a `subarchitect` turn and not judged downward, they
 * travel upward to the goal architect in the same boundary the report
 * pass re-renders the top pack, with no PM turn in between. Every other
 * open concern stays in the queue below the architect — unjudged,
 * assigned to a follow-up task, a duplicate of one, or pending plan-checker
 * judgment — and is listed for the reviewer, PM or plan checker that must
 * judge it next; a failed judgment leaves it undisposed and pending there.
 * Whatever the funnel handled below (a concern or debt an open task owns,
 * a concern the PM closed as stale) is omitted from both lists. A referred
 * concern an architect turn of the same audience already showed is omitted
 * too, until a raise with a later seq than that turn reopens it, so each
 * evidence epoch is brought once. Debts are unaffected.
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
  const debts = partitionDebts(
    input.debtRecords,
    input.planText,
    input.tasks,
    input.scope.holds ?? [],
  );
  return {
    forwarded: concerns.open.filter((concern) => {
      const disposition = concerns.dispositions.get(concern.id);
      const reportedUpward =
        disposition === undefined &&
        concerns.derived
          .get(concern.id)
          ?.raisers.some((raiser) => raiser.step === "subarchitect");
      if (disposition?.kind !== "architect" && !reportedUpward) return false;
      const seen = shown.get(concern.id);
      return (
        seen === undefined ||
        (concerns.derived.get(concern.id)?.lastSeq ?? 0) > seen
      );
    }),
    debts: debts.open,
  };
}
