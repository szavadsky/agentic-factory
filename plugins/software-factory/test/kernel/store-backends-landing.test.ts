import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import {
  branchFiles,
  makeBackendGoal,
  removeGoal,
  runClosingLaunch,
  runFirstLaunch,
} from "./backend-helpers.js";

describe("KERNEL0 scenario over every artifact backend", () => {
  describe("same-repo landing", () => {
    it("lands the first launch's writes on the goal branch before the relaunch", async () => {
      const goal = await makeBackendGoal("same-repo");
      try {
        await runFirstLaunch(goal);
        const landed = branchFiles(goal.repo, "factory/demo");
        for (const file of [
          ".factory/artifacts/demo/plan.md",
          ".factory/artifacts/demo/tasks/alpha.md",
          ".factory/artifacts/demo/iterations/1/summary.md",
        ]) {
          expect(landed).toContain(file);
        }
        expect(
          landed.some((file) => /records\/[^/]+\/end\.yaml$/.test(file)),
        ).toBe(false);
        expect(
          fs.readdirSync(goal.recordsDir).some((name) => /^\d{5}-/.test(name)),
        ).toBe(true);
        // The relaunch reads what the first launch wrote and lands its own
        // last writes on the same branch.
        await runClosingLaunch(goal);
        expect(branchFiles(goal.repo, "factory/demo")).toContain(
          ".factory/artifacts/demo/iterations/2/summary.md",
        );
      } finally {
        removeGoal(goal);
      }
    }, 60_000);
  });
});
