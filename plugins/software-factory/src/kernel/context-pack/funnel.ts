/** The architect pack's concern and debt sections: survivors of the funnel, plus its digest. */

import { partitionDebts } from "../derive/debt.js";
import type { StepRecord, TaskFile } from "../types.js";
import { partitionConcerns } from "./misc.js";
import type {
  ConcernScope,
  ContextPackInput,
  HandledConcern,
} from "./types.js";

/**
 * What reaches the architect: forwarded concerns and the open debt register.
 * Whatever the funnel handled below (a concern or debt an open task owns, a
 * concern the PM closed as stale) leaves both lists and becomes one digest
 * line in `handled`.
 */
export function funnelSections(input: {
  concernRecords: readonly StepRecord[];
  debtRecords: readonly StepRecord[];
  tasks: readonly TaskFile[];
  scope: ConcernScope;
  planText: string;
}): Pick<ContextPackInput, "forwarded" | "debts" | "handled"> {
  const concerns = partitionConcerns(input.concernRecords, {
    ...input.scope,
    tasks: input.tasks,
  });
  const debts = partitionDebts(input.debtRecords, input.planText, input.tasks);
  return {
    forwarded: concerns.open,
    debts: debts.open,
    handled: [
      ...concerns.handled,
      ...debts.owned.map(({ debt, slug }) => ({
        id: debt.id ?? debt.text,
        text: debt.text,
        how: `folded into ${slug}`,
      })),
    ],
  };
}

/** The digest lines a pack input carries; none when the funnel handled nothing. */
export function handledOf(
  input: Pick<ContextPackInput, "handled">,
): HandledConcern[] {
  return input.handled ?? [];
}
