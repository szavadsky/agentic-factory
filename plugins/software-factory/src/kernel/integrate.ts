/** The integration's public surface; the merge and kept-land paths are split under `integrate/`. */

export type {
  GoalHeadJudgement,
  MergeResult,
} from "./integrate/types.js";
export { judgeGoalHead } from "./integrate/goal-head.js";
export { mergeTask } from "./integrate/merge-task.js";
export { runKeptLand } from "./integrate/kept-land.js";
