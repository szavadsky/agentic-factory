import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("infra-aware drain", () => {
  it("skips steward, stall-PM and checker stages when a drain ends in an infra fault", async () => {
    const { repo, goal } = setupFlowRepo({
      limits: { usd: 0.5 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req) =>
          fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "auth",
              details: "invalid api key",
            },
          }),
        {
          when: (req) =>
            fakeTurnIdentity(req).slug === "alpha" &&
            fakeTurnIdentity(req).step === "implement",
        },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ status: "failed", summary: "beta failed" }),
          );
          return fakeTurnResult(req, { usage: { costUsd: 0.75 } });
        },
        {
          when: (req) =>
            fakeTurnIdentity(req).slug === "beta" &&
            fakeTurnIdentity(req).step === "implement",
        },
      );

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n## alpha\nAlpha.\n\n## beta\nBeta.\n\n## gamma\nGamma.\n",
        "utf8",
      );
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      // Open pending task so plancheck would normally run at wave end.
      await writeTask(
        runtime,
        task("gamma", { deps: ["ghost"], scope: ["gamma.txt"] }),
      );

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).toBe("infra");
      expect(result.cause?.detail).toContain("alpha: auth: invalid api key");
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "steward")).toBe(false);
      expect(records.some((r) => r.step === "stall-routes")).toBe(false);
      expect(
        harness.calls.some(
          (call) =>
            fakeTurnIdentity(call).step === PLAN_CHECK_STEP ||
            fakeTurnIdentity(call).step === "pm",
        ),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
