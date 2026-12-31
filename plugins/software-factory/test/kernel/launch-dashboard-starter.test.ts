import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { DASHBOARD_REDIRECT_REL_PATH } from "../../src/core/git/private-artifacts.js";
import { runGoal } from "../../src/kernel/launch.js";
import { redPin } from "../helpers/pin-gate.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, doneHarness, makeGoal } from "./e2e-helpers.js";

describe("launch dashboard starter", () => {
  it("runs without a dashboard when no starter is passed", async () => {
    const root = makeTmp("factory-dashboard-starter-");
    const goal = makeGoal();
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        pinBuild: redPin(root),
        harnesses: { fake: doneHarness() },
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("done");
      expect(
        fs.existsSync(path.join(goal.goalDir, DASHBOARD_REDIRECT_REL_PATH)),
      ).toBe(false);
    } finally {
      cleanup(goal);
      removeTreeSync(root);
    }
  });

  it("invokes an injected starter and stops its handle at launch end", async () => {
    const root = makeTmp("factory-dashboard-starter-");
    const goal = makeGoal();
    const events: string[] = [];
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        pinBuild: redPin(root),
        harnesses: { fake: doneHarness() },
        priceSource: testPriceSource(goal.repo.dir),
        startDashboard: async (opts) => {
          events.push(`start:${opts.goal}:${opts.goalDir}`);
          return {
            stop: async () => {
              events.push("stop");
            },
          };
        },
      });
      expect(result.stop).toBe("done");
      expect(events).toEqual([`start:demo:${goal.goalDir}`, "stop"]);
    } finally {
      cleanup(goal);
      removeTreeSync(root);
    }
  });
});
