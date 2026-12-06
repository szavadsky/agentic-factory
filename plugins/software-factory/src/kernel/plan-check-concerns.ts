import {
  debtRegisterLine,
  formatOpenConcern,
  openConcerns,
} from "./context-pack.js";
import { partitionDebts } from "./derive.js";
import type { StepRecord, TaskFile } from "./types.js";

/** The open concerns the checker judges, carrying any PM hold mark, or `none`. */
export function openConcernLines(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  heldBy: ReadonlyMap<string, readonly string[]>,
): string {
  const open = openConcerns(records, tasks);
  const debts = partitionDebts(records, undefined, tasks).open;
  const lines = [
    ...open.map((concern) =>
      formatOpenConcern(concern, heldBy.get(concern.id)),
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
