import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runGoal } from "../../src/kernel/launch.js";
import { DEFAULT_INFRA_RETRY_MS } from "../../src/kernel/launch-bounds.js";
import { runPm } from "../../src/kernel/pm.js";
import {
  PLAN_CHECK_STEP,
  planChecksSinceConsult,
  runPlanCheck,
} from "../../src/kernel/plan-check.js";
import { testPriceSource } from "../helpers/price-source.js";
import {
  DEFAULT_RUN_YAML,
  cleanup,
  makeGoal,
  simpleTask,
  writePlan,
  writeTask as writeGoalTask,
} from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { task } from "./helpers.js";
import {
  DEFAULT_ALIASES,
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const READINESS = {
  kind: "infra",
  cause: "timeout",
  details: "omp RPC timeout waiting for ready (60000ms)",
} as const;

describe("readiness timeout wait limits", () => {
  it("retries a readiness timeout on the same leg then the next for the PM and the plan checker", async () => {
    const aliases = {
      ...DEFAULT_ALIASES,
      pm: {
        harness: "fake",
        model: "fake-pm",
        fallbacks: [{ model: "fake-pm-b" }],
      },
      "plan-checker": {
        harness: "fake",
        model: "fake-check",
        fallbacks: [{ model: "fake-check-b" }],
      },
    };
    const { repo, goal } = setupFlowRepo({ aliases });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req) => fakeTurnResult(req, { stop: READINESS }), {
        when: (req) =>
          fakeTurnIdentity(req).step === "pm" && req.model.id === "fake-pm",
        fallback: true,
      });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "filed no tasks" }));
          return fakeTurnResult(req);
        },
        {
          when: (req) =>
            fakeTurnIdentity(req).step === "pm" && req.model.id === "fake-pm-b",
          fallback: true,
        },
      );
      harness.script((req) => fakeTurnResult(req, { stop: READINESS }), {
        when: (req) =>
          fakeTurnIdentity(req).step === PLAN_CHECK_STEP &&
          req.model.id === "fake-check",
        fallback: true,
      });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "plan progresses",
              planCheck: { verdict: "progress", evidence: [], followUps: [] },
            }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (req) =>
            fakeTurnIdentity(req).step === PLAN_CHECK_STEP &&
            req.model.id === "fake-check-b",
          fallback: true,
        },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const pm = await runPm(runtime, {
        iteration: 1,
        state,
        cwd: runtime.paths.goalCheckout,
      });
      expect(pm.status).toBe("done");
      expect(
        harness.calls
          .filter((call) => fakeTurnIdentity(call).step === "pm")
          .map((call) => call.model.id),
      ).toEqual(["fake-pm", "fake-pm-b"]);

      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n- beta — Beta.\n",
        "utf8",
      );
      const checkState = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const check = await runPlanCheck(runtime, {
        iteration: 1,
        round: 1,
        state: checkState,
      });
      expect(check.verdict).toBe("progress");
      expect(check.infra).toBeUndefined();
      expect(
        harness.calls
          .filter((call) => fakeTurnIdentity(call).step === PLAN_CHECK_STEP)
          .map((call) => call.model.id),
      ).toEqual(["fake-check", "fake-check-b"]);
      const checks = (await runtime.store.listRecords()).filter(
        (record) => record.step === PLAN_CHECK_STEP,
      );
      expect(planChecksSinceConsult(checks)).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("waits and reruns an exhausted readiness turn on the plan checker without spending a round", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { planCheckRounds: 2 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req) => fakeTurnResult(req, { stop: READINESS }), {
        when: whenTurn({ step: PLAN_CHECK_STEP }),
      });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "plan progresses",
              planCheck: { verdict: "progress", evidence: [], followUps: [] },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_CHECK_STEP }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const sleeps: number[] = [];
      runtime.sleep = async (ms) => {
        sleeps.push(ms);
      };
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n- beta — Beta.\n",
        "utf8",
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const check = await runPlanCheck(runtime, {
        iteration: 1,
        round: 1,
        state,
      });
      expect(check.verdict).toBe("progress");
      expect(sleeps).toEqual([DEFAULT_INFRA_RETRY_MS]);
      const checks = (await runtime.store.listRecords()).filter(
        (record) => record.step === PLAN_CHECK_STEP,
      );
      expect(checks).toHaveLength(2);
      expect(checks[0]?.stop).toEqual(READINESS);
      expect(checks[1]?.outcome?.status).toBe("done");
      expect(planChecksSinceConsult(checks)).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("ends the launch resumable with one message past the configurable total, charging no turn", async () => {
    const runYaml = DEFAULT_RUN_YAML.replace(
      "iterations: 1,",
      "iterations: 1, infraWaitSeconds: 0.002,",
    );
    const goal = makeGoal({ runYaml });
    try {
      const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
      harness.script((req, ctx) => {
        writePlan(
          goal.goalDir,
          "# Milestone 1\n\n## alpha\nCreate alpha.txt.\nDone when: alpha.txt exists.\n",
        );
        ctx.writeOutcome(
          outcome({ summary: "planned alpha", decision: "continue" }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        writeGoalTask(goal.goalDir, simpleTask("alpha", "alpha.txt"));
        ctx.writeOutcome(outcome({ summary: "filed alpha" }));
        return fakeTurnResult(req);
      });
      harness.script((req) => fakeTurnResult(req, { stop: READINESS }), {
        when: (req) => fakeTurnIdentity(req).step === "implement",
        fallback: true,
      });

      const sleeps: number[] = [];
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: harness },
        priceSource: testPriceSource(goal.repo.dir),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      expect(result.stop).toBe("infra");
      expect(result.cause).toContain(
        "launch infra-wait limit 0.002s reached; relaunch to retry",
      );
      expect(result.cause).toBe(
        "infrastructure stop during iteration 1: launch infra-wait limit 0.002s reached; relaunch to retry",
      );
      expect(sleeps).toEqual([2]);
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "implement",
        ),
      ).toHaveLength(1);
      expect(result.state.tasks.alpha!.turns).toBe(0);
      expect(result.state.tasks.alpha!.status).toBe("ready");
      expect(result.state.tasks.alpha!.park).toBeUndefined();
      expect(
        fs.existsSync(path.join(goal.goalDir, "iterations/1/summary.md")),
      ).toBe(true);
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("ends a boundary outage at the total wait limit with one operator message", async () => {
    const runYaml = DEFAULT_RUN_YAML.replace(
      "iterations: 1,",
      "iterations: 1, infraWaitSeconds: 0.002,",
    );
    const goal = makeGoal({ runYaml });
    try {
      const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
      harness.script((req) => fakeTurnResult(req, { stop: READINESS }), {
        when: (req) => fakeTurnIdentity(req).step === "architect",
        fallback: true,
      });
      const sleeps: number[] = [];
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: harness },
        priceSource: testPriceSource(goal.repo.dir),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.stop).toBe("infra");
      expect(result.cause).toBe(
        "launch infra-wait limit 0.002s reached; relaunch to retry",
      );
      expect(sleeps).toEqual([2]);
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("shares one total across a boundary wait and later dispatch waits in the same launch", async () => {
    const runYaml = DEFAULT_RUN_YAML.replace(
      "iterations: 1,",
      "iterations: 1, infraWaitSeconds: 7,",
    );
    const goal = makeGoal({ runYaml });
    try {
      const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
      let architectCalls = 0;
      harness.script(
        (req, ctx) => {
          architectCalls += 1;
          if (architectCalls <= 3) {
            return fakeTurnResult(req, { stop: READINESS });
          }
          writePlan(
            goal.goalDir,
            "# Milestone 1\n\n## alpha\nCreate alpha.txt.\nDone when: alpha.txt exists.\n",
          );
          ctx.writeOutcome(
            outcome({ summary: "planned alpha", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (req) => fakeTurnIdentity(req).step === "architect",
          fallback: true,
        },
      );
      harness.script((req, ctx) => {
        writeGoalTask(goal.goalDir, simpleTask("alpha", "alpha.txt"));
        ctx.writeOutcome(outcome({ summary: "filed alpha" }));
        return fakeTurnResult(req);
      });
      harness.script((req) => fakeTurnResult(req, { stop: READINESS }), {
        when: (req) => fakeTurnIdentity(req).step === "implement",
        fallback: true,
      });

      const sleeps: number[] = [];
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: harness },
        priceSource: testPriceSource(goal.repo.dir),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      expect(result.stop).toBe("infra");
      expect(result.cause).toContain("launch infra-wait limit 7s reached");
      expect(sleeps).toEqual([5000, 1000, 1000]);
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "implement",
        ),
      ).toHaveLength(2);
      expect(result.state.tasks.alpha!.turns).toBe(0);
      expect(result.state.tasks.alpha!.status).toBe("ready");
    } finally {
      cleanup(goal);
    }
  }, 60_000);
});
