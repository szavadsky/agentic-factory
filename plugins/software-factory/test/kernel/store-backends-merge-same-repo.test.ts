import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type BackendGoal,
  branchFiles,
  historyFiles,
  makeBackendGoal,
  privateHits,
  removeGoal,
  runKernelScenario,
  tracked,
} from "./backend-helpers.js";
import {
  expectGoalReadable,
  expectMergedStore,
} from "./store-backends-helpers.js";

/** The same-repo backend commits its artifacts in the hosting checkout and lands them on the goal branch. */
function expectSameRepoLayout(goal: BackendGoal): void {
  const files = tracked(goal.repo);
  expect(files).toContain(".factory/artifacts/demo/tasks/alpha.md");
  expect(files).toContain(".factory/artifacts/demo/plan.md");
  // Kernel records live in the records root, outside the committed tree.
  expect(files.some((file) => /records\/[^/]+\/end\.yaml$/.test(file))).toBe(
    false,
  );
  expect(fs.existsSync(path.join(goal.goalDir, "records"))).toBe(false);
  expect(
    fs.readdirSync(goal.recordsDir).some((name) => /^\d{5}-/.test(name)),
  ).toBe(true);
  expect(files).toContain(".factory/artifacts/demo/iterations/1/summary.md");
  expect(files).toContain(".factory/artifacts/demo/iterations/2/summary.md");
  expect(privateHits(files)).toEqual([]);
  // The goal branch carries the same writes, so a merge of the goal has them.
  const branch = branchFiles(goal.repo, "factory/demo");
  for (const file of [
    ".factory/artifacts/demo/tasks/alpha.md",
    ".factory/artifacts/demo/plan.md",
    ".factory/artifacts/demo/iterations/1/summary.md",
    ".factory/artifacts/demo/iterations/2/summary.md",
  ]) {
    expect(branch).toContain(file);
  }
  expect(branch.some((file) => /records\/[^/]+\/end\.yaml$/.test(file))).toBe(
    false,
  );
  expect(privateHits(branch)).toEqual([]);
  expect(
    goal.repo.git([
      "show",
      "factory/demo:.factory/artifacts/demo/tasks/alpha.md",
    ]).stdout,
  ).toContain("slug: alpha");
  expect(privateHits(historyFiles(goal.repo))).toEqual([]);
  expect(goal.repo.git(["status", "--porcelain"]).stdout).toBe("");
  expect(goal.repo.git(["log", "-1", "--format=%s"]).stdout).toBe(
    "factory: demo artifacts",
  );
}

describe("KERNEL0 scenario over every artifact backend", () => {
  describe("merge", () => {
    it("merges alpha and persists its artifacts through same-repo", async () => {
      const goal = await makeBackendGoal("same-repo");
      try {
        await runKernelScenario(goal);
        await expectMergedStore(goal);
        await expectGoalReadable(goal);
        expect(
          goal.repo.git(["show", "factory/demo:alpha.txt"]).stdout.trim(),
        ).toBe("alpha");
        expectSameRepoLayout(goal);
      } finally {
        removeGoal(goal);
      }
    }, 60_000);
  });
});
