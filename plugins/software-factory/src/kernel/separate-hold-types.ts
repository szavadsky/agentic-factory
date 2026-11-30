import type { StepRecord, TaskFile } from "./types.js";

/** What a separate-hold sync reads: the iteration, the task files and the records. */
export interface SeparateHoldInput {
  iteration: number;
  tasks: TaskFile[];
  records: StepRecord[];
}
