/** Shared setup for the parallel epic consult tests: a flag-on goal with two epics and drained dispatch state. */
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, GOAL_PLAN } from "./saga-helpers.js";
import { noBound } from "../helpers/consult-bound.js";

export const FLAG_ON = {
  hierarchy: { depth: 2, allowParallelArchitectFlows: true },
};

/** `pmSteps` configures the PM flow; each step may name the `preassess` prompt. */
export async function goal(
  options: { tasks?: boolean; semaphores?: boolean; pmSteps?: unknown[] } = {},
) {
  const { repo, goal: name } = setupFlowRepo({
    process: options.pmSteps
      ? { ...FLAG_ON, pm: { steps: options.pmSteps } }
      : FLAG_ON,
    ...(options.semaphores
      ? {
          semaphores: [
            { name: "overall", max: 1 },
            { name: "harness-sem", max: 1 },
          ],
          limits: { overallSemaphore: "overall" },
          harnessSemaphores: { fake: "harness-sem" },
        }
      : {}),
  });
  if (options.pmSteps) {
    fs.mkdirSync(path.join(repo.dir, ".factory/prompts"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, ".factory/prompts/preassess.md"),
      "Assess the run before the derive turn.\n",
      "utf8",
    );
  }
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, name, { fake: harness });
  const goalDir = runtime.store.goalDir;
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/beta.md"), BETA_PLAN, "utf8");
  if (options.tasks !== false) {
    await writeTask(runtime, task("alpha.build", { epic: "alpha" }));
    await writeTask(runtime, task("beta.build", { epic: "beta" }));
  }
  return { repo, runtime, harness, goalDir };
}

export function drainedState(
  runtime: KernelRuntime,
  epics: string[],
  opts: DispatchState["opts"] = { ...noBound },
) {
  const state: DispatchState = {
    runtime,
    opts,
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(),
    infra: new Map(),
    cancelled: false,
    epicDrains: new Map(),
    epicConsultsInFlight: new Set(),
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    sleep: async () => {},
    launchStartedAt: 0,
    launchSeqAfter: 0,
  };
  for (const epic of epics)
    state.epicDrains.set(epic, makeCause("boundary", `${epic} drained`));
  return state;
}

export const isSubarchitect = whenTurn({ step: "subarchitect" });
export const isPm = whenTurn({ step: "pm" });

export function decided(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({ summary: "alpha plan stands", decision: "done" }),
    );
    return fakeTurnResult(req);
  };
}

export const settle = (state: DispatchState) =>
  Promise.allSettled([...state.running.values()].map((r) => r.promise));
