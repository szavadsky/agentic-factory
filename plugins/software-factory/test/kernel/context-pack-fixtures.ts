/** Pack input shared by the context-pack test files. */

import type { ContextPackInput } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { task } from "./helpers.js";

const tasks = [task("a"), task("b", { deps: ["a"] })];

export function sectionPackInput(): ContextPackInput {
  return {
    goal: "sections",
    iteration: 2,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/sections",
    integrationBranch: "factory/sections",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    dataPath: "/goal/iterations/2/context-data.json",
    tasks,
    state: derive(tasks, []),
    steers: [],
    setup: [],
    gates: [],
    forwarded: [],
    debts: [],
    planCheck: {
      iteration: 1,
      verdict: "architect",
      evidence: [{ item: "a", status: "missing", evidence: "no task file" }],
    },
  };
}
