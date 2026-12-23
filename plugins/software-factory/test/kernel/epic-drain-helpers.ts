/**
 * Shared setup for the epic drain source tests: a depth-2 goal whose register
 * names alpha and beta, a dispatch state over a real runtime, and the clean
 * and progress checker turns.
 */
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeRuntime, setupFlowRepo, whenTurn } from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, GOAL_PLAN } from "./saga-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

export const FLAG_ON = {
  hierarchy: { depth: 2, allowParallelArchitectFlows: true },
};
export const FLAG_OFF = { hierarchy: { depth: 2 } };

export const URGENT_ALPHA =
  "---\nepic: alpha\nurgent: true\n---\nStop the alpha rollout and consult me.\n";
export const URGENT_BETA =
  "---\nepic: beta\nurgent: true\n---\nStop the beta rollout and consult me.\n";
export const URGENT_GOAL = "---\nurgent: true\n---\nStop the whole goal now.\n";

export interface SagaCtx {
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
  harness: FakeHarness;
  goalDir: string;
}

/** A depth-2 goal whose register names alpha and beta, both with plans. */
export async function sagaGoal(
  process: Record<string, unknown>,
  limits?: Record<string, unknown>,
): Promise<SagaCtx> {
  const { repo, goal } = setupFlowRepo({
    process,
    ...(limits ? { limits } : {}),
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const goalDir = runtime.store.goalDir;
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/beta.md"), BETA_PLAN, "utf8");
  return { repo, runtime, harness, goalDir };
}

/** A dispatch state over a real runtime, carrying only the fields the stage reads. */
export function dispatchState(runtime: KernelRuntime): DispatchState {
  return {
    runtime,
    opts: { ...noBound },
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    epicDrains: new Map(),
    epicConsultsInFlight: new Set(),
    boundarySteers: new Set(),
    seenSteers: new Set(),
    holds: [],
    liveSteers: new LiveSteerSessions(),
    sleep: async () => {},
    now: Date.now,
    launchStartedAt: 0,
    launchSeqAfter: 0,
  };
}

/** A clean checker report: an architect verdict with no finding and no follow-up. */
export function cleanChecker(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "plan stands",
        planCheck: { verdict: "architect", evidence: [], followUps: [] },
      }),
    );
    return fakeTurnResult(req);
  };
}

/** A checker report that resumes dispatch: progress with nothing to follow up. */
export function progressChecker(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "plan progresses",
        planCheck: { verdict: "progress", evidence: [], followUps: [] },
      }),
    );
    return fakeTurnResult(req);
  };
}

export function alphaCheck(req: Parameters<FakeTurnHandler>[0]): boolean {
  return (
    whenTurn({ step: PLAN_CHECK_STEP })(req) &&
    promptWithFolder(req).includes("epics/alpha.md") &&
    !promptWithFolder(req).includes("epics/beta.md")
  );
}

export function betaCheck(req: Parameters<FakeTurnHandler>[0]): boolean {
  return (
    whenTurn({ step: PLAN_CHECK_STEP })(req) &&
    promptWithFolder(req).includes("epics/beta.md") &&
    !promptWithFolder(req).includes("epics/alpha.md")
  );
}
