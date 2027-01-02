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
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { makeCause } from "../../src/kernel/cause.js";
import { hierarchySchema } from "../../src/kernel/config/flow-schema.js";
import { parseLayerTolerant } from "../../src/kernel/config/load.js";
import { limitsSchema } from "../../src/kernel/config/limits-schema.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { drainAllows } from "../../src/kernel/dispatch-admit.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { recordedEpicDrains } from "../../src/kernel/epic-drain-roster.js";
import type { Finding } from "../../src/kernel/findings.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { appendPark, scriptMeta } from "../../src/kernel/record.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { Cause, KernelRuntime } from "../../src/kernel/types.js";
import { outcomeSchema } from "../../src/kernel/types/outcome.js";
import { causeText, deriveState, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  DEFAULT_ALIASES,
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
    opts: {},
    iteration: 1,
    taskTurnsStarted: 0,
    planCheckFindings: [],
    running: new Map(),
    started: new Set(overrides.started ?? []),
    infra: new Map(),
    infraConsultedSlugs: new Set(),
    cancelled: false,
    drain: overrides.drain,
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
    dispatched: await runDispatch(ctx.runtime, { iteration: 2 }),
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

  it("lets a running epic B task finish on an urgent steer for A, starts nothing else, runs status-only checker once, then opens the consult", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: DEFAULT_ALIASES,
      process: DEPTH_TWO,
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    writeTwoEpicGoal(runtime);
    try {
      await writeTask(runtime, task("beta.build", { epic: "beta" }));
      await writeTask(
        runtime,
        task("beta.later", { epic: "beta", deps: ["beta.build"] }),
      );
      harness.script(
        implementer("beta.build.txt", async () => {
          await writeTask(runtime, task("alpha.later", { epic: "alpha" }));
          await postSteer(runtime.store, "s1", URGENT_ALPHA);
        }),
        { when: whenTurn({ slug: "beta.build", step: "implement" }) },
      );
      harness.script(implementer("task.txt"), {
        when: whenTurn({ step: "implement" }),
        fallback: true,
      });
      harness.script(approver(), {
        when: whenTurn({ step: "review" }),
        fallback: true,
      });
      const callOrder: string[] = [];
      harness.script(
        (req, ctx) => {
          callOrder.push(PLAN_CHECK_STEP);
          ctx.writeOutcome(
            outcome({
              summary: "status reported once",
              planCheck: {
                verdict: "progress",
                evidence: [],
                followUps: [
                  {
                    kind: "amend",
                    slug: "alpha.later",
                    reason: "must not run before forced consult",
                  },
                ],
              },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );
      harness.script(
        (req, ctx) => {
          callOrder.push("architect");
          ctx.writeOutcome(
            outcome({
              summary: "consult opened for urgent steer",
              decision: "done",
              steerAnswers: [{ steer: "s1", answer: "noted" }],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }) },
      );
      harness.script(
        (req, ctx) => {
          callOrder.push("subarchitect");
          ctx.writeOutcome(
            outcome({ summary: "epic report", decision: "done" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "subarchitect" }) },
      );

      const dispatched = await runDispatch(runtime, { iteration: 1 });
      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause!)).toBe("steer: s1 marked urgent");

      const afterDispatch = await deriveState(runtime);
      expect(afterDispatch.tasks["beta.build"]!.status).toBe("merged");
      expect(afterDispatch.tasks["alpha.later"]!.status).toBe("ready");
      expect(afterDispatch.tasks["beta.later"]!.status).toBe("ready");
      expect(
        harness.calls.filter((call) => {
          const id = fakeTurnIdentity(call);
          return id.slug === "alpha.later" || id.slug === "beta.later";
        }),
      ).toHaveLength(0);

      const recordsAfterDispatch = await runtime.store.listRecords();
      expect(
        recordsAfterDispatch.filter((record) => record.step === "epic-drains"),
      ).toHaveLength(0);
      expect(
        recordsAfterDispatch.filter(
          (record) => record.drainedEpics !== undefined,
        ),
      ).toHaveLength(0);

      callOrder.length = 0;
      const boundary = await runBoundary(runtime, {
        iteration: 2,
        relaunch: false,
      });
      expect(boundary.decision).toBe("done");
      expect(callOrder.filter((step) => step === PLAN_CHECK_STEP)).toEqual([
        PLAN_CHECK_STEP,
      ]);
      expect(callOrder[0]).toBe(PLAN_CHECK_STEP);
      expect(callOrder.indexOf("architect")).toBeGreaterThan(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("retired epic-drain fields remain readable", () => {
  it("loads configs carrying the retired option and limit, stripping both with warnings", () => {
    const findings: Finding[] = [];
    const warnings: Finding[] = [];
    const parsed = parseLayerTolerant(
      hierarchySchema,
      {
        depth: 2,
        allowParallelArchitectFlows: true,
        subarchitect: {
          prompt: "subarchitect",
          repairPrompt: "architect-repair",
        },
      },
      "process.yaml",
      findings,
      warnings,
    );
    expect(parsed).toBeDefined();
    expect(parsed?.depth).toBe(2);
    expect(parsed).not.toHaveProperty("allowParallelArchitectFlows");
    expect(findings).toEqual([]);
    expect(warnings.map((w) => w.key)).toEqual(["allowParallelArchitectFlows"]);

    const findings2: Finding[] = [];
    const warnings2: Finding[] = [];
    const limits = parseLayerTolerant(
      limitsSchema,
      { iterations: 1, planCheckRounds: 2, epicConsults: 3 },
      "run.yaml",
      findings2,
      warnings2,
    );
    expect(limits).toBeDefined();
    expect(limits).not.toHaveProperty("epicConsults");
    expect(findings2).toEqual([]);
    expect(warnings2.map((w) => w.key)).toEqual(["epicConsults"]);
  });

  it("reads historical epic-drains records and accepts the outcome epicConsults field", async () => {
    const { repo, goal } = setupFlowRepo({ process: DEPTH_TWO });
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    try {
      await runtime.store.appendRecord(scriptMeta(1, "epic-drains"), {
        ok: true,
        drainedEpics: [
          { epic: "alpha", cause: makeCause("steer", "s1 marked urgent") },
        ],
      });
      const records = await runtime.store.listRecords();
      expect(recordedEpicDrains(records, 1)).toEqual([
        { epic: "alpha", cause: makeCause("steer", "s1 marked urgent") },
      ]);
      const parsed = outcomeSchema.parse(
        outcome({
          summary: "selects epics to consult",
          epicConsults: ["alpha"],
        }),
      );
      expect(parsed.epicConsults).toEqual(["alpha"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
