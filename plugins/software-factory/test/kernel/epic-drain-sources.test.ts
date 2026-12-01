/**
 * Epic-scoped drain sources with `allowParallelArchitectFlows` on: an
 * epic-attributed urgent steer, an epic status-only checker round, and an
 * exhausted epic checker budget each drain that epic alone. The goal drain is
 * never written and the goal checker keeps its own stage.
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
import { makeCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { runEpicCheckStage } from "../../src/kernel/dispatch-epic-check.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import {
  applyUrgentDrain,
  urgentSteers,
} from "../../src/kernel/dispatch-urgent.js";
import { postSteer, scanInbox } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { appendPark } from "../../src/kernel/record.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, GOAL_PLAN } from "./saga-helpers.js";

const FLAG_ON = { hierarchy: { depth: 2, allowParallelArchitectFlows: true } };
const FLAG_OFF = { hierarchy: { depth: 2 } };

const URGENT_ALPHA =
  "---\nepic: alpha\nurgent: true\n---\nStop the alpha rollout and consult me.\n";
const URGENT_BETA =
  "---\nepic: beta\nurgent: true\n---\nStop the beta rollout and consult me.\n";
const URGENT_GOAL = "---\nurgent: true\n---\nStop the whole goal now.\n";

interface SagaCtx {
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
  harness: FakeHarness;
  goalDir: string;
}

/** A depth-2 goal whose register names alpha and beta, both with plans. */
async function sagaGoal(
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
function dispatchState(runtime: KernelRuntime): DispatchState {
  return {
    runtime,
    opts: {},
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
}

/** An implement turn that drops `steers` (id, text) in the inbox before it works. */
function droppingImplementer(
  runtime: KernelRuntime,
  slug: string,
  steers: ReadonlyArray<readonly [string, string]>,
): FakeTurnHandler {
  return async (req, ctx) => {
    for (const [id, text] of steers) await postSteer(runtime.store, id, text);
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
    ctx.writeOutcome(outcome({ summary: `${slug} implemented` }));
    return fakeTurnResult(req);
  };
}

/** A task turn that writes its file and approves; the fallback for unnamed tasks. */
function workingImplementer(): FakeTurnHandler {
  return async (req, ctx) => {
    const slug = fakeTurnIdentity(req).slug;
    if (slug === undefined) throw new Error("implement turn names no slug");
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
    ctx.writeOutcome(outcome({ summary: "implemented" }));
    return fakeTurnResult(req);
  };
}

function approver(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "approved", verdict: "approve" }));
    return fakeTurnResult(req);
  };
}

/** A clean checker report: an architect verdict with no finding and no follow-up. */
function cleanChecker(): FakeTurnHandler {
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
function progressChecker(): FakeTurnHandler {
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

/** The state after a dispatch, from the files on disk. */
async function dispatchedState(runtime: KernelRuntime) {
  return derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
}

async function urgentEpicSteer(
  process: Record<string, unknown>,
  steers: ReadonlyArray<readonly [string, string]> = [["s1", URGENT_ALPHA]],
) {
  const ctx = await sagaGoal(process);
  try {
    await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
    await writeTask(ctx.runtime, task("alpha.later", { epic: "alpha" }));
    await writeTask(ctx.runtime, task("beta.build", { epic: "beta" }));
    ctx.harness.script(
      droppingImplementer(ctx.runtime, "alpha.build", steers),
      { when: whenTurn({ slug: "alpha.build", step: "implement" }) },
    );
    ctx.harness.script(workingImplementer(), {
      when: whenTurn({ step: "implement" }),
      fallback: true,
    });
    ctx.harness.script(approver(), {
      when: whenTurn({ step: "review" }),
      fallback: true,
    });
    ctx.harness.script(cleanChecker(), {
      when: whenTurn({ step: PLAN_CHECK_STEP }),
      fallback: true,
    });
    return {
      ctx,
      dispatched: await runDispatch(ctx.runtime, { iteration: 1 }),
    };
  } catch (err) {
    cleanupFlowRepo(ctx.repo);
    throw err;
  }
}

/** One status-only epic round that finds alpha's task unsupported and writes anyway. */
function alphaChecker(ctx: SagaCtx): FakeTurnHandler {
  return (req, turned) => {
    fs.appendFileSync(
      path.join(ctx.goalDir, "epics/alpha.md"),
      "\n- checker stray.\n",
      "utf8",
    );
    fs.appendFileSync(
      path.join(ctx.runtime.store.tasksDir, "alpha.build.md"),
      "\nchecker stray.\n",
      "utf8",
    );
    turned.writeOutcome(
      outcome({
        summary: "alpha's plan does not hold",
        planCheck: {
          verdict: "architect",
          evidence: [
            {
              item: "alpha.build",
              status: "below-standard",
              evidence: "no gate covers alpha.txt",
            },
          ],
          followUps: [],
        },
      }),
    );
    return fakeTurnResult(req);
  };
}

function alphaCheck(req: Parameters<FakeTurnHandler>[0]): boolean {
  return (
    whenTurn({ step: PLAN_CHECK_STEP })(req) &&
    req.prompt.includes("epics/alpha.md") &&
    !req.prompt.includes("epics/beta.md")
  );
}

function betaCheck(req: Parameters<FakeTurnHandler>[0]): boolean {
  return (
    whenTurn({ step: PLAN_CHECK_STEP })(req) &&
    req.prompt.includes("epics/beta.md") &&
    !req.prompt.includes("epics/alpha.md")
  );
}

async function seedCheck(
  runtime: KernelRuntime,
  epic: string | undefined,
): Promise<void> {
  await runtime.store.appendRecord(
    {
      iteration: 1,
      step: PLAN_CHECK_STEP,
      round: 1,
      actor: "agent",
      ...(epic !== undefined ? { architect: epic } : {}),
    },
    {
      stop: { kind: "done" },
      outcome: outcome({
        summary: "checked",
        planCheck: { verdict: "progress", evidence: [], followUps: [] },
      }),
    },
  );
}

function registerUrgentEpicSteer(): void {
  it("drains only the steered epic when the flag is on, so another epic finishes", async () => {
    const { ctx, dispatched } = await urgentEpicSteer(FLAG_ON);
    try {
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.cause).toBeUndefined();
      const state = await dispatchedState(ctx.runtime);
      expect(state.tasks["alpha.build"]!.status).toBe("merged");
      expect(state.tasks["beta.build"]!.status).toBe("merged");
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
      // Urgency stays the owner's exception: the steer pends for the consult.
      const pending = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(pending.map((steer) => [steer.id, steer.epic])).toEqual([
        ["s1", "alpha"],
      ]);
      expect(
        (await ctx.runtime.store.listRecords()).filter(
          (record) => record.step === "pm",
        ),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the goal drain for the same steer when the flag is off", async () => {
    const { ctx, dispatched } = await urgentEpicSteer(FLAG_OFF);
    try {
      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause!)).toBe("steer: s1 marked urgent");
      const state = await dispatchedState(ctx.runtime);
      expect(state.tasks["alpha.build"]!.status).toBe("merged");
      expect(state.tasks["beta.build"]!.status).toBe("ready");
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("drains each epic whose urgent steer is in the same batch, and not the goal", async () => {
    const { ctx, dispatched } = await urgentEpicSteer(FLAG_ON, [
      ["s1", URGENT_ALPHA],
      ["s3", URGENT_BETA],
    ]);
    try {
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.cause).toBeUndefined();
      expect(
        dispatched.drainedEpics?.map(({ epic, cause }) => [
          epic,
          causeText(cause),
        ]),
      ).toEqual([
        ["alpha", "steer: s1 marked urgent"],
        ["beta", "steer: s3 marked urgent"],
      ]);
      const state = await dispatchedState(ctx.runtime);
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
      expect(state.tasks["beta.build"]!.status).toBe("ready");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the goal drain when a goal-wide urgent steer follows an epic one in the same batch", async () => {
    const { ctx, dispatched } = await urgentEpicSteer(FLAG_ON, [
      ["s1", URGENT_ALPHA],
      ["s2", URGENT_GOAL],
    ]);
    try {
      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause!)).toBe("steer: s2 marked urgent");
      const state = await dispatchedState(ctx.runtime);
      expect(state.tasks["beta.build"]!.status).toBe("ready");
      expect(state.tasks["alpha.later"]!.status).toBe("ready");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
}

/** The goal checker reads every plan; an epic checker reads only its own. */
function goalCheck(req: Parameters<FakeTurnHandler>[0]): boolean {
  return (
    whenTurn({ step: PLAN_CHECK_STEP })(req) &&
    req.prompt.includes("epics/alpha.md") &&
    req.prompt.includes("plan.md")
  );
}

/**
 * A parked alpha task ends the wave at the goal checker, which lands `steers`
 * (id, text) in the inbox after the poll that would have found them.
 */
async function waveEndSteers(steers: ReadonlyArray<readonly [string, string]>) {
  const ctx = await sagaGoal(FLAG_ON);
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
    { when: goalCheck },
  );
  ctx.harness.script(cleanChecker(), { when: alphaCheck });
  return { ctx, dispatched: await runDispatch(ctx.runtime, { iteration: 2 }) };
}

function registerWaveEndUrgentSteer(): void {
  it("routes an epic urgent steer that lands during a wave-end turn to that epic alone", async () => {
    const { ctx, dispatched } = await waveEndSteers([["s1", URGENT_ALPHA]]);
    try {
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.cause).toBeUndefined();
      const pending = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(pending.map((steer) => [steer.id, steer.epic])).toEqual([
        ["s1", "alpha"],
      ]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("sets one drain per attributed urgent steer from a scan, so the wave-end scan drains every epic", async () => {
    const ctx = await sagaGoal(FLAG_ON);
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      await postSteer(ctx.runtime.store, "s3", URGENT_BETA);
      const urgent = urgentSteers(
        ctx.runtime,
        await scanInbox(ctx.runtime.store, { settleMs: 0 }),
      );
      const state = dispatchState(ctx.runtime);
      applyUrgentDrain(state, urgent!);

      expect([...state.epicDrains.keys()]).toEqual(["alpha", "beta"]);
      expect(causeText(state.epicDrains.get("beta")!)).toBe(
        "steer: s3 marked urgent",
      );
      expect(state.drain).toBeUndefined();
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the goal drain when a wave-end scan finds a goal-wide urgent steer after an epic one", async () => {
    const { ctx, dispatched } = await waveEndSteers([
      ["s1", URGENT_ALPHA],
      ["s2", URGENT_GOAL],
    ]);
    try {
      expect(dispatched.reason).toBe("drained");
      expect(causeText(dispatched.cause!)).toBe("steer: s2 marked urgent");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
}

function registerEpicCheckerRound(): void {
  it("runs a status-only epic round and drains only the epic it sends to its architect", async () => {
    const ctx = await sagaGoal(FLAG_ON, { planCheckRounds: 1 });
    try {
      await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
      await writeTask(ctx.runtime, task("beta.build", { epic: "beta" }));
      const alphaPlan = path.join(ctx.goalDir, "epics/alpha.md");
      const alphaTask = path.join(ctx.runtime.store.tasksDir, "alpha.build.md");
      const planBefore = fs.readFileSync(alphaPlan, "utf8");
      const taskBefore = fs.readFileSync(alphaTask, "utf8");
      ctx.harness.script(alphaChecker(ctx), { when: alphaCheck });
      ctx.harness.script(progressChecker(), { when: betaCheck });

      const state = dispatchState(ctx.runtime);
      await runEpicCheckStage(state);

      expect([...state.epicDrains.keys()]).toEqual(["alpha"]);
      const cause = state.epicDrains.get("alpha")!;
      expect(cause.kind).toBe("boundary");
      expect(cause.detail).toContain("architect");
      expect(cause.detail).toContain("below-standard");
      expect(cause.detail).toContain("no gate covers alpha.txt");
      expect(state.drain).toBeUndefined();
      expect(state.planCheckFindings).toEqual([]);
      expect(state.planCheckVerdict).toBeUndefined();
      // Status-only: the checker's own plan/task writes are rolled back.
      expect(fs.readFileSync(alphaPlan, "utf8")).toBe(planBefore);
      expect(fs.readFileSync(alphaTask, "utf8")).toBe(taskBefore);
      const checks = (await ctx.runtime.store.listRecords())
        .filter(
          (record) =>
            record.step === PLAN_CHECK_STEP && record.actor === "agent",
        )
        .map((record) => record.architect);
      expect(checks).toEqual(["alpha", "beta"]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("does not drain an epic whose checker stops on infra", async () => {
    const ctx = await sagaGoal(FLAG_ON);
    try {
      await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: alphaCheck },
      );

      const state = dispatchState(ctx.runtime);
      await runEpicCheckStage(state);

      expect(state.epicDrains.size).toBe(0);
      expect(state.drain).toBeUndefined();
      expect(ctx.harness.calls).toHaveLength(1);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("drains each epic whose own planCheckRounds are spent without a checker turn", async () => {
    const ctx = await sagaGoal(FLAG_ON, { planCheckRounds: 1 });
    try {
      await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
      await writeTask(ctx.runtime, task("beta.build", { epic: "beta" }));
      await seedCheck(ctx.runtime, undefined);
      await seedCheck(ctx.runtime, "alpha");
      await seedCheck(ctx.runtime, "beta");

      const state = dispatchState(ctx.runtime);
      await runEpicCheckStage(state);

      expect([...state.epicDrains.keys()].sort()).toEqual(["alpha", "beta"]);
      for (const epic of ["alpha", "beta"]) {
        expect(state.epicDrains.get(epic)!.detail).toContain(
          "planCheckRounds spent",
        );
      }
      expect(state.drain).toBeUndefined();
      expect(ctx.harness.calls).toHaveLength(0);
      expect(
        (await ctx.runtime.store.listRecords()).filter(
          (record) =>
            record.step === PLAN_CHECK_STEP && record.actor === "agent",
        ),
      ).toHaveLength(3);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
}

describe("epic drain sources", () => {
  registerUrgentEpicSteer();
  registerWaveEndUrgentSteer();
  registerEpicCheckerRound();
});
