import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { task } from "./helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("infra-aware drain", () => {
  it("skips steward, stall-PM and checker stages when a drain ends in an infra fault", async () => {
    await runDispatchScenario({
      repo: { limits: { usd: 0.5 }, onInfra: "stop" },
      tasks: [
        task("alpha", { scope: ["alpha.txt"] }),
        task("beta", { scope: ["beta.txt"] }),
        // Open pending task so plancheck would normally run at wave end.
        task("gamma", { deps: ["ghost"], scope: ["gamma.txt"] }),
      ],
      script: (harness, { goalDir }) => {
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
        fs.writeFileSync(
          path.join(goalDir, "plan.md"),
          "# Plan\n\n## alpha\nAlpha.\n\n## beta\nBeta.\n\n## gamma\nGamma.\n",
          "utf8",
        );
      },
      assert: ({ dispatch, records, harness }) => {
        expect(dispatch.reason).toBe("infra");
        expect(dispatch.cause?.detail).toContain(
          "alpha: auth: invalid api key",
        );
        expect(records.some((r) => r.step === "steward")).toBe(false);
        expect(records.some((r) => r.step === "stall-routes")).toBe(false);
        expect(
          harness.calls.some(
            (call) =>
              fakeTurnIdentity(call).step === PLAN_CHECK_STEP ||
              fakeTurnIdentity(call).step === "pm",
          ),
        ).toBe(false);
      },
    });
  }, 60_000);
});
