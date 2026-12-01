/**
 * A drained epic's consult at wave end (`pass: "parallel"`): it runs under the
 * integration lock beside a task turn, a landing merge waits for it, a top-plan
 * write is rolled back and recorded, a failure keeps the epic drained, and a
 * second trigger for the same epic is dropped.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  emptyUsage,
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { waveEnd } from "../../src/kernel/dispatch-end.js";
import { spawnEpicConsults } from "../../src/kernel/dispatch-epic-consult.js";
import type { DispatchState } from "../../src/kernel/dispatch-types.js";
import { integrationExclusive } from "../../src/kernel/integration-lock.js";
import {
  iterationSpend,
  settledTurns,
} from "../../src/kernel/dispatch-state.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { LiveSteerSessions } from "../../src/kernel/sessions.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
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

async function goal(options: { tasks?: boolean; semaphores?: boolean } = {}) {
  const { repo, goal: name } = setupFlowRepo({
    process: FLAG_ON,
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

/** A launch bound with `units` left; counts what the consults spend. */
function bound(units: number) {
  const counter = { left: units, spent: 0 };
  return {
    counter,
    consultBound: {
      hasUnit: () => counter.left > 0,
      spend: () => {
        counter.left -= 1;
        counter.spent += 1;
      },
    },
  };
}

function drainedState(
  runtime: KernelRuntime,
  epics: string[],
  opts: DispatchState["opts"] = {},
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

const isSubarchitect = whenTurn({ step: "subarchitect" });

function decided(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({ summary: "alpha plan stands", decision: "done" }),
    );
    return fakeTurnResult(req);
  };
}

const settle = (state: DispatchState) =>
  Promise.allSettled([...state.running.values()].map((r) => r.promise));

describe("parallel epic consult", () => {
  it("runs beside a task turn while a landing merge waits for it", async () => {
    const ctx = await goal();
    try {
      let consultStarted!: () => void;
      let probeStarted!: () => void;
      const consultIn = new Promise<void>((r) => (consultStarted = r));
      const probeIn = new Promise<void>((r) => (probeStarted = r));
      ctx.harness.script(
        async (req, turned) => {
          consultStarted();
          // Only returns once the task turn is live on the same harness.
          await probeIn;
          turned.writeOutcome(outcome({ summary: "ok", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: isSubarchitect },
      );
      ctx.harness.script(
        async (req) => {
          probeStarted();
          await consultIn;
          return fakeTurnResult(req);
        },
        { when: (req) => req.prompt === "task turn" },
      );

      const state = drainedState(ctx.runtime, ["alpha"]);
      expect(spawnEpicConsults(state)).toBe(true);
      await consultIn;
      let landed = false;
      const merge = integrationExclusive(ctx.runtime, async () => {
        landed = true;
      });
      const taskTurn = ctx.harness.turn({
        model: { id: "fake" } as never,
        cwd: ctx.goalDir,
        prompt: "task turn",
        timeouts: { idleMs: 1000, wallMs: 1000 },
      });
      await Promise.all([taskTurn, settle(state)]);
      await merge;

      expect(landed).toBe(true);
      const call = ctx.harness.calls.find((c) => isSubarchitect(c))!;
      expect(call.prompt).toContain("- pass: `parallel`");
      expect(state.running.size).toBe(0);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("holds the merge until the consult ends", async () => {
    const ctx = await goal();
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let inTurn!: () => void;
      const started = new Promise<void>((r) => (inTurn = r));
      ctx.harness.script(
        async (req, turned) => {
          inTurn();
          await gate;
          turned.writeOutcome(outcome({ summary: "ok", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: isSubarchitect },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await started;
      const order: string[] = [];
      const merge = integrationExclusive(ctx.runtime, async () => {
        order.push("merge");
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(order).toEqual([]);
      order.push("released");
      release();
      await merge;
      await settle(state);
      expect(order).toEqual(["released", "merge"]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("rolls back a top-plan write and owns only the epic's plan", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(
        (req, turned) => {
          fs.appendFileSync(
            path.join(ctx.goalDir, "plan.md"),
            "\n- stray.\n",
            "utf8",
          );
          fs.appendFileSync(
            path.join(ctx.goalDir, "epics/alpha.md"),
            "\n- own edit.\n",
            "utf8",
          );
          turned.writeOutcome(outcome({ summary: "ok", decision: "done" }));
          return fakeTurnResult(req);
        },
        { when: isSubarchitect },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(fs.readFileSync(path.join(ctx.goalDir, "plan.md"), "utf8")).toBe(
        GOAL_PLAN,
      );
      expect(
        fs.readFileSync(path.join(ctx.goalDir, "epics/alpha.md"), "utf8"),
      ).toContain("own edit");
      const records = await ctx.runtime.store.listRecords();
      const reconcile = records.filter(
        (r) => r.step === "subarchitect-reconcile",
      );
      expect(reconcile).toHaveLength(1);
      expect(JSON.stringify(reconcile[0])).toContain("plan.md");
      expect(JSON.stringify(reconcile[0])).not.toContain("epics/alpha.md");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("records a failed consult, keeps the epic drained and drops a second trigger", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isSubarchitect },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      expect(spawnEpicConsults(state)).toBe(true);
      // Same epic again while live: dropped.
      expect(spawnEpicConsults(state)).toBe(false);
      await settle(state);
      // And again after it failed: still dropped, no retry this iteration.
      expect(spawnEpicConsults(state)).toBe(false);

      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(state.drain).toBeUndefined();
      expect(ctx.harness.calls.filter((c) => isSubarchitect(c))).toHaveLength(
        1,
      );
      const failed = (await ctx.runtime.store.listRecords()).filter(
        (r) => r.step === "subarchitect-parallel",
      );
      expect(failed).toHaveLength(1);
      expect(failed[0]!.architect).toBe("alpha");
      expect(JSON.stringify(failed[0])).toContain("quota");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("spawns a drained epic's consult at the dispatch wave end", async () => {
    const ctx = await goal({ tasks: false });
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      const state = drainedState(ctx.runtime, ["alpha"]);
      const snapshot = derive(
        await ctx.runtime.store.listTasks(),
        await ctx.runtime.store.listRecords(),
        ctx.runtime.configs.process.flows,
      );
      expect(await waveEnd(state, snapshot, 0, new Set())).toBe("continue");
      expect([...state.running.keys()]).toContain("epic-consult:alpha");
      await settle(state);
      const call = ctx.harness.calls.find((c) => isSubarchitect(c))!;
      expect(call.prompt).toContain("- pass: `parallel`");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("consults each drained epic once and none that is not drained", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);
      expect(
        ctx.harness.calls.filter((c) => c.prompt.includes("- epic: `beta`")),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("spends one launch unit per started consult and refuses the rest once spent", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      const launch = bound(1);
      const state = drainedState(ctx.runtime, ["alpha", "beta"], launch);
      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);
      // The bound is spent: beta is never consulted and stays drained.
      expect(spawnEpicConsults(state)).toBe(false);
      expect(launch.counter.spent).toBe(1);
      expect(state.epicDrains.has("beta")).toBe(true);
      expect(ctx.harness.calls.filter((c) => isSubarchitect(c))).toHaveLength(
        1,
      );
      // A dropped second trigger for alpha spends nothing.
      expect(launch.counter.left).toBe(0);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("refuses a consult at the wave end with the bound spent and leaves the epic drained", async () => {
    const ctx = await goal({ tasks: false });
    try {
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isSubarchitect, fallback: true },
      );
      const launch = bound(0);
      const state = drainedState(ctx.runtime, ["alpha"], launch);
      const snapshot = derive(
        await ctx.runtime.store.listTasks(),
        await ctx.runtime.store.listRecords(),
        ctx.runtime.configs.process.flows,
      );
      const wave = await waveEnd(state, snapshot, 0, new Set());
      expect(wave).not.toBe("continue");
      expect(state.running.size).toBe(0);
      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(ctx.harness.calls.filter((c) => isSubarchitect(c))).toHaveLength(
        0,
      );
      expect(launch.counter.spent).toBe(0);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("counts a consult that starts and fails, and starts no second one", async () => {
    const ctx = await goal({ tasks: false });
    try {
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isSubarchitect, fallback: true },
      );
      const launch = bound(1);
      const state = drainedState(ctx.runtime, ["alpha"], launch);
      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);
      expect(launch.counter.spent).toBe(1);
      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(spawnEpicConsults(state)).toBe(false);
      expect(launch.counter.spent).toBe(1);
      expect(ctx.harness.calls.filter((c) => isSubarchitect(c))).toHaveLength(
        1,
      );
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("stays out of the turn budget, inside the spend, and off the overall semaphore", async () => {
    const ctx = await goal({ semaphores: true });
    try {
      const sems = semaphoresFor(ctx.runtime.configs);
      const heldInTurn: number[][] = [];
      ctx.harness.script(
        (req, turned) => {
          heldInTurn.push([sems.held("overall"), sems.held("harness-sem")]);
          turned.writeOutcome(outcome({ summary: "ok", decision: "done" }));
          return fakeTurnResult(req, {
            usage: { ...emptyUsage(), costUsd: 0.5 },
          });
        },
        { when: isSubarchitect },
      );
      // The overall slots are all taken elsewhere; the consult still runs.
      const overall = sems.tryAcquire(["overall"])!;
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);
      overall();

      expect(heldInTurn).toEqual([[1, 1]]);
      expect(sems.held("overall")).toBe(0);
      expect(sems.held("harness-sem")).toBe(0);
      const records = await ctx.runtime.store.listRecords();
      expect(
        records.some((r) => r.actor === "agent" && r.slug === undefined),
      ).toBe(true);
      expect(settledTurns(records, 1)).toBe(0);
      expect(
        iterationSpend(records, 1, {}, ctx.runtime.configs.run.priceIds),
      ).toBeCloseTo(0.5, 10);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("shares the harness semaphore with task turns", async () => {
    const ctx = await goal({ semaphores: true });
    try {
      const sems = semaphoresFor(ctx.runtime.configs);
      ctx.harness.script(decided(), { when: isSubarchitect });
      const harnessSlot = sems.tryAcquire(["harness-sem"])!;
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await new Promise((r) => setTimeout(r, 100));
      expect(ctx.harness.calls.filter((c) => isSubarchitect(c))).toHaveLength(
        0,
      );
      harnessSlot();
      await settle(state);
      expect(ctx.harness.calls.filter((c) => isSubarchitect(c))).toHaveLength(
        1,
      );
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
});
