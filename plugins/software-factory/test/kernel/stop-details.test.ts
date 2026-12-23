import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { testPriceSource } from "../helpers/price-source.js";
import {
  cleanup,
  makeGoal,
  simpleTask,
  writeTask as writeGoalTask,
  writePlan,
} from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { cause, task } from "./helpers.js";
import { scriptStallLeave } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

/** The scrubbed one-line text a provider.no-route stop carries. */
const NO_ROUTE = "provider.no-route Model unavailable: local-host/missing-free";

describe("infra stop details", () => {
  registerInfraStopDetailsPart1();
  registerInfraStopDetailsPart2();
  registerInfraStopDetailsPart3();
  registerInfraStopDetailsPart4();
});

function registerInfraStopDetailsPart1(): void {
  it("shows a no-route stop's details in the dispatch cause and keeps the record verbatim", async () => {
    await runDispatchScenario({
      repo: { onInfra: "stop" },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        withKernelRoleFallbacks(harness).script(
          (req) =>
            fakeTurnResult(req, {
              stop: { kind: "infra", cause: "auth", details: NO_ROUTE },
            }),
          { fallback: true },
        );
      },
      assert: ({ dispatch, records }) => {
        expect(dispatch.reason).toBe("infra");
        expect(dispatch.cause).toEqual({
          kind: "boundary",
          detail: `task: auth: ${NO_ROUTE}`,
        });
        const stepRecord = records.find((r) => r.step === "implement");
        expect(stepRecord?.stop).toEqual({
          kind: "infra",
          cause: "auth",
          details: NO_ROUTE,
        });
      },
    });
  }, 180_000);
}

function registerInfraStopDetailsPart2(): void {
  it("prints a stop without details as before", async () => {
    await runDispatchScenario({
      repo: { onInfra: "stop" },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        withKernelRoleFallbacks(harness).script(
          (req) =>
            fakeTurnResult(req, { stop: { kind: "infra", cause: "auth" } }),
          { fallback: true },
        );
      },
      assert: ({ dispatch }) => {
        expect(dispatch.reason).toBe("infra");
        expect(dispatch.cause).toEqual({
          kind: "boundary",
          detail: "task: auth",
        });
      },
    });
  }, 180_000);
}

function registerInfraStopDetailsPart3(): void {
  it("keeps refusal details in the park cause", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        withKernelRoleFallbacks(harness).script((req) =>
          fakeTurnResult(req, {
            stop: { kind: "refusal", details: "content policy refusal" },
          }),
        );
        scriptStallLeave(harness, ["task"]);
      },
      assert: ({ dispatch, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("parked");
        expect(state.tasks.task!.cause).toEqual(
          cause("refused: content policy refusal"),
        );
      },
    });
  }, 180_000);
}

function registerInfraStopDetailsPart4(): void {
  it("carries the details through the launch stop text and the iteration summary", async () => {
    const goal = makeGoal({ onInfra: "stop" });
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
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: { kind: "infra", cause: "auth", details: NO_ROUTE },
          }),
        {
          when: (req) => fakeTurnIdentity(req).step === "implement",
          fallback: true,
        },
      );

      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 2,
        harnesses: { fake: harness },
        priceSource: testPriceSource(goal.repo.dir),
      });
      const stopText = `infrastructure stop during iteration 1: alpha: auth: ${NO_ROUTE}; relaunch to retry`;
      expect(result.stop).toBe("infra");
      expect(result.cause).toBe(stopText);

      const summary = fs.readFileSync(
        path.join(goal.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(summary).toContain("status: stopped-with-debt");
      expect(summary).toContain(`- boundary: ${stopText}`);
      expect(
        fs.existsSync(path.join(goal.goalDir, "iterations/2/summary.md")),
      ).toBe(false);
      const dashboard = fs.readFileSync(
        path.join(goal.goalDir, "dashboard.html"),
        "utf8",
      );
      expect(dashboard).toContain(
        '<span class="badge stop-infra">stopped: infrastructure stop</span>',
      );
      expect(dashboard).toContain(stopText);
    } finally {
      cleanup(goal);
    }
  }, 180_000);
}
