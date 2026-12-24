/** The record-derived facts a PM rung check reads. */

import { knownDebtIds } from "../derive.js";
import type { StepRecord } from "../types.js";
import type { PmCheck, PmHistory } from "./turn-check-types.js";
import { amendsUsed } from "./validation.js";

export function pmHistory(records: StepRecord[], check: PmCheck): PmHistory {
  return {
    amendsUsed: amendsUsed(records, check.iteration),
    debtIds: knownDebtIds(records),
    records,
  };
}
