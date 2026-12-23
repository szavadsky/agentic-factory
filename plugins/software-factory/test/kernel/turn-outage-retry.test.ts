/**
 * Every checker orchestration step against a fake outage: the step waits
 * (the recorded infra sleep), reruns the same turn, and uses the rerun's
 * result. An exhausted outage propagates as the step's infra stop; the
 * step's first attempt keeps its infra record, never a done outcome.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { derive } from "../../src/kernel/derive.js";
import { runEpicCheckStage } from "../../src/kernel/dispatch-epic-check.js";
import { PLAN_CHECK_STEP, runPlanCheck } from "../../src/kernel/plan-check.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  alphaCheck,
  dispatchState,
  FLAG_ON,
  progressChecker,
  sagaGoal,
} from "./epic-drain-helpers.js";
import { causeText, task } from "./helpers.js";
import { ALPHA_PLAN, GOAL_PLAN } from "./saga-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import {
  ALIASES,
  betaPlan,
  expectOutageAttemptsThenDone,
  outageStep,
  scriptAuthOutages,
  seedGoalCheck,
  stepRecords,
  waitingOutage,
} from "./turn-outage-retry-helpers.js";

describe("plan checker outage", () => {
  it("waits, reruns the checker turn, and uses its verdict", async () => {
    const {
      result: turn,
      sleeps,
      records,
    } = await outageStep({
      when: whenTurn({ step: PLAN_CHECK_STEP }),
      respond: (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "plan progresses",
            planCheck: { verdict: "progress", evidence: [], followUps: [] },
          }),
        );
        return fakeTurnResult(req);
      },
      prepare: betaPlan,
      run: async (runtime) => {
        const state = derive(
          await runtime.store.listTasks(),
          await runtime.store.listRecords(),
          runtime.configs.process.flows,
        );
        return runPlanCheck(runtime, { iteration: 1, round: 1, state });
      },
    });

    expect(turn.verdict).toBe("progress");
    expect(turn.infra).toBeUndefined();
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    const checks = records.filter(
      (record) => record.step === PLAN_CHECK_STEP && record.actor === "agent",
    );
    expectOutageAttemptsThenDone(checks);
  }, 180_000);

  it("an exhausted outage stops the boundary as infra, never as checked", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.configs.run.onInfra = "stop";
      await betaPlan(runtime);
      scriptAuthOutages(harness, whenTurn({ step: PLAN_CHECK_STEP }));

      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 1,
      });

      expect(boundary.decision).toBe("blocked");
      expect(boundary.stop?.cause).toBe("auth");
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "architect")).toBe(false);
      const checks = records.filter((r) => r.step === PLAN_CHECK_STEP);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.outcome).toBeUndefined();
      expect(checks[0]?.stop?.kind).toBe("infra");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);

  it("a drain signal during the wait ends it without rerunning", async () => {
    const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await betaPlan(runtime);
      scriptAuthOutages(harness, whenTurn({ step: PLAN_CHECK_STEP }));
      const signals = createDrainController(() => Promise.resolve());
      runtime.signals = signals;
      const sleeps = waitingOutage(runtime);
      const recordSleep = runtime.sleep;
      let firstSleep = true;
      runtime.sleep = async (ms) => {
        await recordSleep?.(ms);
        if (firstSleep) {
          firstSleep = false;
          await signals.handleSignal("SIGTERM");
        }
      };

      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 1,
      });

      expect(boundary.decision).toBe("blocked");
      expect(boundary.stop?.cause).toBe("auth");
      expect(sleeps).toHaveLength(1);
      const checks = (await runtime.store.listRecords()).filter(
        (r) => r.step === PLAN_CHECK_STEP,
      );
      expect(checks).toHaveLength(1);
      expect(checks[0]?.stop?.kind).toBe("infra");
      expect(checks[0]?.outcome).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
});

describe("epic checker outage", () => {
  it.skipIf(process.platform === "win32")(
    "waits, reruns the epic check, and uses its verdict",
    async () => {
      const ctx = await sagaGoal(FLAG_ON);
      try {
        await writeTask(ctx.runtime, task("alpha.build", { epic: "alpha" }));
        const sleeps = waitingOutage(ctx.runtime);
        scriptAuthOutages(ctx.harness, alphaCheck);
        ctx.harness.script(progressChecker(), { when: alphaCheck });

        const stop = await runEpicCheckStage(dispatchState(ctx.runtime));

        expect(stop).toBeUndefined();
        expect(sleeps.length).toBeGreaterThanOrEqual(1);
        const checks = (await ctx.runtime.store.listRecords()).filter(
          (r) => r.step === PLAN_CHECK_STEP && r.architect === "alpha",
        );
        expectOutageAttemptsThenDone(checks);
      } finally {
        cleanupFlowRepo(ctx.repo);
      }
    },
    180_000,
  );
});

describe("dispatch-side checker outage", () => {
  it("an exhausted mid-iteration plan checker ends the wave as a resumable infra stop", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      limits: { planCheckRounds: 2 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.configs.run.onInfra = "stop";
      // A missing dep keeps the task out of dispatch with its plan still open.
      await writeTask(runtime, task("beta", { deps: ["gone"] }));
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n- beta — Beta.\n",
        "utf8",
      );
      scriptAuthOutages(harness, whenTurn({ step: PLAN_CHECK_STEP }));

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).toBe("infra");
      expect(result.infraOutage).toBe(true);
      expect(causeText(result.cause)).toContain(
        "plan checker stopped on infrastructure: auth: token outage",
      );
      const checks = await stepRecords(runtime, PLAN_CHECK_STEP);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.outcome).toBeUndefined();
      expect(checks[0]?.stop).toMatchObject({ kind: "infra", cause: "auth" });

      // A relaunch resumes: the check the stop never closed runs again.
      const second = new FakeHarness({ id: "fake" });
      const relaunched = await makeRuntime(repo, goal, { fake: second });
      second.script(progressChecker(), {
        when: whenTurn({ step: PLAN_CHECK_STEP }),
      });
      const resumed = await runDispatch(relaunched, {
        ...noBound,
        iteration: 1,
      });
      expect(resumed.reason).not.toBe("infra");
      const rerun = await stepRecords(relaunched, PLAN_CHECK_STEP);
      expect(rerun).toHaveLength(2);
      expect(rerun[1]?.stop?.kind).toBe("done");
      expect(rerun[1]?.outcome?.planCheck?.verdict).toBe("progress");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);

  it.skipIf(process.platform === "win32")(
    "an exhausted epic checker ends the wave as a resumable infra stop",
    async () => {
      const { repo, goal } = setupFlowRepo({
        process: FLAG_ON,
        aliases: ALIASES,
        limits: { planCheckRounds: 2 },
      });
      try {
        const harness = new FakeHarness({ id: "fake" });
        const runtime = await makeRuntime(repo, goal, { fake: harness });
        runtime.configs.run.onInfra = "stop";
        fs.mkdirSync(path.join(runtime.store.goalDir, "epics"), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(runtime.store.goalDir, "plan.md"),
          GOAL_PLAN,
          "utf8",
        );
        fs.writeFileSync(
          path.join(runtime.store.goalDir, "epics/alpha.md"),
          ALPHA_PLAN,
          "utf8",
        );
        // A missing dep keeps the task out of dispatch with its epic still open.
        await writeTask(
          runtime,
          task("alpha.build", { epic: "alpha", deps: ["gone"] }),
        );
        // The goal's rounds are spent, so the wave end reaches the epics.
        for (let round = 0; round < runtime.limits.planCheckRounds; round++)
          await seedGoalCheck(runtime);
        scriptAuthOutages(harness, alphaCheck);

        const result = await runDispatch(runtime, {
          ...noBound,
          iteration: 1,
        });

        expect(result.reason).toBe("infra");
        expect(result.infraOutage).toBe(true);
        expect(causeText(result.cause)).toContain(
          "epic plan checker stopped on infrastructure: auth: token outage",
        );
        expect(result.drainedEpics).toBeUndefined();
        const checks = (await stepRecords(runtime, PLAN_CHECK_STEP)).filter(
          (record) => record.iteration === 1,
        );
        expect(checks.map((record) => record.architect)).toEqual(["alpha"]);
        expect(checks[0]?.outcome).toBeUndefined();
        expect(checks[0]?.stop).toMatchObject({ kind: "infra", cause: "auth" });

        // A relaunch resumes: the epic checker keeps its unspent round.
        const second = new FakeHarness({ id: "fake" });
        const relaunched = await makeRuntime(repo, goal, { fake: second });
        second.script(progressChecker(), { when: alphaCheck });
        const resumed = await runDispatch(relaunched, {
          ...noBound,
          iteration: 1,
        });
        expect(resumed.reason).not.toBe("infra");
        const rerun = (await stepRecords(relaunched, PLAN_CHECK_STEP)).filter(
          (record) => record.iteration === 1,
        );
        expect(rerun).toHaveLength(2);
        expect(rerun[1]?.stop?.kind).toBe("done");
        expect(rerun[1]?.outcome?.planCheck?.verdict).toBe("progress");
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    180_000,
  );
});
