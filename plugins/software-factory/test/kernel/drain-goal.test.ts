/**
 * Drain behavior that holds without the per-epic split: a goal drain refuses
 * unstarted tasks and lets started ones finish, and every urgent steer or
 * wave-end scan drains the whole goal with `allowParallelArchitectFlows`
 * unset.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { drainAllows } from "../../src/kernel/dispatch-admit.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { appendPark } from "../../src/kernel/record.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { Cause, KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { causeText, deriveState, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN, approver, BETA_PLAN, GOAL_PLAN } from "./saga-helpers.js";
import { implementer } from "./steer-helpers.js";
import { outcome } from "./test-env.js";

/** Depth 2 without `allowParallelArchitectFlows`: the per-epic option is unset. */
const DEPTH_TWO = { hierarchy: { depth: 2 } };

const URGENT_ALPHA =
  "---\nepic: alpha\nurgent: true\n---\nStop the alpha rollout and consult me.\n";
const URGENT_GOAL = "---\nurgent: true\n---\nStop the whole goal now.\n";

/** A dispatch state with no per-epic drains. */
function drainState(overrides: {
  drain?: Cause;
  started?: string[];
}): DispatchState {
  return {
    runtime: {} as KernelRuntime,
    opts: { ...noBound },
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(overrides.started ?? []),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    drain: overrides.drain,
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

function goalDrainCause(): Cause {
  return makeCause("boundary", "iteration turn limit reached");
}

/** Writes the two-epic register and both epic plans into one goal directory. */
function writeTwoEpicGoal(runtime: KernelRuntime): void {
  const goalDir = runtime.store.goalDir;
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  for (const [rel, text] of [
    ["plan.md", GOAL_PLAN],
    ["epics/alpha.md", ALPHA_PLAN],
    ["epics/beta.md", BETA_PLAN],
  ] as const)
    fs.writeFileSync(path.join(goalDir, rel), text, "utf8");
}

async function depthTwoGoal(process: Record<string, unknown>) {
  const { repo, goal } = setupFlowRepo({ process });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  writeTwoEpicGoal(runtime);
  return { repo, runtime, harness };
}

/** A plan checker that reports the plan stands. */
function planStandingChecker(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "plan checked",
        planCheck: { verdict: "architect", evidence: [], followUps: [] },
      }),
    );
    return fakeTurnResult(req);
  };
}

/** The goal checker reads every plan, so its prompt names alpha's and the goal's. */
function goalCheckerTurn(req: Parameters<FakeTurnHandler>[0]): boolean {
  if (!whenTurn({ step: PLAN_CHECK_STEP })(req)) return false;
  const prompt = promptWithFolder(req);
  return prompt.includes("epics/alpha.md") && prompt.includes("plan.md");
}

/** An urgent steer dropped mid-implement drains the whole goal. */
async function urgentGoalSteer(
  steers: ReadonlyArray<readonly [string, string]> = [["s1", URGENT_ALPHA]],
) {
  const ctx = await depthTwoGoal(DEPTH_TWO);
  try {
    await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
    await writeTask(ctx.runtime, task("alpha.later", { epic: "alpha" }));
    await writeTask(ctx.runtime, task("beta.build", { epic: "beta" }));
    ctx.harness.script(
      implementer("alpha.build.txt", async () => {
        for (const [id, text] of steers)
          await postSteer(ctx.runtime.store, id, text);
      }),
      { when: whenTurn({ slug: "alpha.build", step: "implement" }) },
    );
    ctx.harness.script(implementer("task.txt"), {
      when: whenTurn({ step: "implement" }),
      fallback: true,
    });
    ctx.harness.script(approver(), {
      when: whenTurn({ step: "review" }),
      fallback: true,
    });
    ctx.harness.script(planStandingChecker(), {
      when: whenTurn({ step: PLAN_CHECK_STEP }),
      fallback: true,
    });
    return {
      ctx,
      dispatched: await runDispatch(ctx.runtime, {
        ...noBound,
        iteration: 1,
      }),
    };
  } catch (err) {
    cleanupFlowRepo(ctx.repo);
    throw err;
  }
}

/** Urgent steers dropped during the wave-end goal check drain the whole goal. */
async function waveEndUrgentSteer(
  steers: ReadonlyArray<readonly [string, string]>,
) {
  const ctx = await depthTwoGoal(DEPTH_TWO);
  await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
  await appendPark(
    ctx.runtime.store,
    { iteration: 1, slug: "alpha.build", round: 1, revision: 0 },
    makeCause("failed", "parked for the test"),
  );
  ctx.harness.script(
    async (req, turned) => {
      for (const [id, text] of steers)
        await postSteer(ctx.runtime.store, id, text);
      turned.writeOutcome(
        outcome({
          summary: "plan stands",
          planCheck: { verdict: "architect", evidence: [], followUps: [] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: goalCheckerTurn },
  );
  ctx.harness.script(
    (req, turned) => {
      turned.writeOutcome(
        outcome({
          summary: "left the park",
          stallRoutes: [
            {
              slug: "alpha.build",
              action: "leave",
              reason: "parked for the test",
            },
          ],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
  return {
    ctx,
    dispatched: await runDispatch(ctx.runtime, { ...noBound, iteration: 2 }),
  };
}

describe("drain allows without the epic split", () => {
  it("refuses every unstarted task on a goal drain, goal-level or epic", () => {
    const drained = drainState({ drain: goalDrainCause() });
    expect(drainAllows(drained, task("goal-level"))).toBe(false);
    expect(drainAllows(drained, task("epic-task", { epic: "e1" }))).toBe(false);
  });

  it("lets a started task finish its flow under a goal drain", () => {
    const drained = drainState({
      drain: goalDrainCause(),
      started: ["a"],
    });
    expect(drainAllows(drained, task("a", { epic: "e1" }))).toBe(true);
  });

  it("allows everything when no drain is set", () => {
    const open = drainState({});
    expect(drainAllows(open, task("a", { epic: "e1" }))).toBe(true);
    expect(drainAllows(open, task("goal-level"))).toBe(true);
  });
});

describe("urgent steer goal drain without the epic option", () => {
  it("drains the whole goal for an epic-attributed urgent steer", async () => {
    const { ctx, dispatched } = await urgentGoalSteer();
    try {
      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause!)).toBe("steer: s1 marked urgent");
      const state = await deriveState(ctx.runtime);
      expect(state.tasks["alpha.build"]!.status).toBe("merged");
      expect(state.tasks["beta.build"]!.status).toBe("ready");
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  });

  it("drains the whole goal when an epic-attributed and a goal-wide urgent steer land in one batch", async () => {
    const { ctx, dispatched } = await urgentGoalSteer([
      ["s1", URGENT_ALPHA],
      ["s2", URGENT_GOAL],
    ]);
    try {
      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause!)).toBe("steer: s1 marked urgent");
      const state = await deriveState(ctx.runtime);
      expect(state.tasks["alpha.build"]!.status).toBe("merged");
      expect(state.tasks["beta.build"]!.status).toBe("ready");
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  });

  it.skipIf(process.platform === "win32")(
    "drains the whole goal when a wave-end scan finds urgent steers",
    async () => {
      const { ctx, dispatched } = await waveEndUrgentSteer([
        ["s1", URGENT_ALPHA],
        ["s2", URGENT_GOAL],
      ]);
      try {
        expect(dispatched.reason).toBe("drained");
        expect(causeText(dispatched.cause!)).toBe("steer: s1 marked urgent");
      } finally {
        cleanupFlowRepo(ctx.repo);
      }
    },
  );
});
