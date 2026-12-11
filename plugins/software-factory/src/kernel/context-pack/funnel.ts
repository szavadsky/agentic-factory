/** The architect pack's open-view sections: survivors of the funnel. */

import { partitionDebts } from "../derive/debt.js";
import type { StepRecord, TaskFile } from "../types.js";
import { partitionConcerns } from "./misc.js";
import type { ConcernScope, ContextPackInput } from "./types.js";

/**
 * What reaches the architect: forwarded concerns and the open debt register.
 * Whatever the funnel handled below (a concern or debt an open task owns, a
 * concern the PM closed as stale) is omitted from both lists.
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
  const debts = partitionDebts(input.debtRecords, input.planText, input.tasks);
  return {
    forwarded: concerns.open,
    debts: debts.open,
  };
}
