import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import {
  type BackendGoal,
  historyFiles,
  makeBackendGoal,
  privateHits,
  removeGoal,
  runKernelScenario,
  tempGoalPaths,
  tracked,
} from "./backend-helpers.js";
import {
  expectGoalReadable,
  expectMergedStore,
} from "./store-backends-helpers.js";

/** The folder backend keeps everything untracked under its ignored root. */
async function expectFolderLayout(goal: BackendGoal): Promise<void> {
  expect(tracked(goal.repo, ".factory/artifacts")).toEqual([]);
  expect(privateHits(historyFiles(goal.repo))).toEqual([]);
  expect(goal.repo.git(["status", "--porcelain"]).stdout).toBe("");
  expect(
    fs.readFileSync(
      path.join(goal.repo.dir, ".factory/artifacts/.gitignore"),
      "utf8",
    ),
  ).toContain("*");
  const store = createArtifactStore(tempGoalPaths(goal.repo), {});
  const records = await store.listRecords();
  const checks = records.find(
    (record) => record.slug === "alpha" && record.step === "checks",
  );
  expect(checks).toBeDefined();
  expect(fs.existsSync(store.records.checksLog(checks!))).toBe(true);
}

describe("KERNEL0 scenario over every artifact backend", () => {
  describe("merge", () => {
    it("merges alpha and persists its artifacts through folder", async () => {
      const goal = await makeBackendGoal("folder");
      try {
        await runKernelScenario(goal);
        await expectMergedStore(goal);
        await expectGoalReadable(goal);
        expect(
          goal.repo.git(["show", "factory/demo:alpha.txt"]).stdout.trim(),
        ).toBe("alpha");
        await expectFolderLayout(goal);
      } finally {
        removeGoal(goal);
      }
    }, 60_000);
  });
});
