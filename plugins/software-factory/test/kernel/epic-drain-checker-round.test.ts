/**
 * Epic drain from a status-only epic checker round: the epic sent to its
 * architect drains alone; a spent checker budget alone drains nothing, while
 * a referral since the epic's last consult drains it without a checker turn.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runEpicCheckStage } from "../../src/kernel/dispatch-epic-check.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  alphaCheck,
  betaCheck,
  dispatchState,
  FLAG_ON,
  progressChecker,
  type SagaCtx,
  sagaGoal,
} from "./epic-drain-helpers.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, writeTask } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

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

async function seedCheck(
  runtime: KernelRuntime,
  epic: string | undefined,
  verdict: "progress" | "architect" = "progress",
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
        planCheck: { verdict, evidence: [], followUps: [] },
      }),
    },
  );
}

describe("epic drain from an epic checker round", () => {
  it.skipIf(process.platform === "win32")(
    "runs a status-only epic round and drains only the epic it sends to its architect",
    async () => {
      const ctx = await sagaGoal(FLAG_ON, { planCheckRounds: 1 });
      try {
        await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
        await writeTask(ctx.runtime, task("beta.build", { epic: "beta" }));
        const alphaPlan = path.join(ctx.goalDir, "epics/alpha.md");
        const alphaTask = path.join(
          ctx.runtime.store.tasksDir,
          "alpha.build.md",
        );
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
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "does not drain an epic whose checker stops on infra",
    async () => {
      const ctx = await sagaGoal(FLAG_ON);
      ctx.runtime.configs.run.onInfra = "stop";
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
    },
    60_000,
  );

  it("does not drain an epic whose checker budget is spent alone, and spends no turn", async () => {
    const ctx = await sagaGoal(FLAG_ON, { planCheckRounds: 1 });
    try {
      await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
      await writeTask(ctx.runtime, task("beta.build", { epic: "beta" }));
      await seedCheck(ctx.runtime, undefined);
      await seedCheck(ctx.runtime, "alpha");
      await seedCheck(ctx.runtime, "beta");

      const state = dispatchState(ctx.runtime);
      await runEpicCheckStage(state);

      // Item 40: a spent budget alone neither forces a consult nor drains.
      expect(state.epicDrains.size).toBe(0);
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

  it("drains only the epic whose spent-budget rounds routed it to the architect", async () => {
    const ctx = await sagaGoal(FLAG_ON, { planCheckRounds: 1 });
    try {
      await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
      await writeTask(ctx.runtime, task("beta.build", { epic: "beta" }));
      await seedCheck(ctx.runtime, "alpha", "architect");
      await seedCheck(ctx.runtime, "beta");

      const state = dispatchState(ctx.runtime);
      await runEpicCheckStage(state);

      // The referral is not suppressed by the spent budget.
      expect([...state.epicDrains.keys()]).toEqual(["alpha"]);
      expect(state.epicDrains.get("alpha")!.detail).toContain(
        "routed to the architect",
      );
      expect(state.drain).toBeUndefined();
      expect(ctx.harness.calls).toHaveLength(0);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
});
