import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import {
  type BackendGoal,
  bareFiles,
  bareGit,
  gitIn,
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

/** The git-repo backend keeps the goal in its own repository and remote. */
function expectGitRepoLayout(goal: BackendGoal): void {
  expect(goal.bare).toBeDefined();
  const files = bareFiles(goal.bare!);
  expect(files).toContain("demo/tasks/alpha.md");
  expect(files).toContain("demo/plan.md");
  expect(
    files.some((file) => /demo\/records\/[^/]+\/end\.yaml$/.test(file)),
  ).toBe(false);
  expect(
    fs.readdirSync(goal.recordsDir).some((name) => /^\d{5}-/.test(name)),
  ).toBe(true);
  expect(files).toContain("demo/iterations/1/summary.md");
  expect(files).toContain("demo/iterations/2/summary.md");
  expect(privateHits(files)).toEqual([]);
  expect(
    privateHits(
      bareGit(goal.bare!, ["log", "--all", "--name-only", "--format="])
        .split("\n")
        .filter((line) => line.length > 0),
    ),
  ).toEqual([]);
  expect(tracked(goal.repo, ".factory/artifacts")).toEqual([]);
  expect(goal.repo.git(["status", "--porcelain"]).stdout).toBe("");
  expect(goal.goalDir.startsWith(goal.repo.dir)).toBe(false);
  // The remote is a local bare repository: the run needs no network.
  const remote = tempGoalPaths(goal.repo).artifacts.remote;
  expect(remote).toBe(goal.bare);
  expect(fs.existsSync(remote!)).toBe(true);
  expect(gitIn(goal.repo.dir, ["remote"])).toBe("");
  expect(gitIn(goal.storeRoot!, ["status", "--porcelain"])).toBe("");
}

describe("KERNEL0 scenario over every artifact backend", () => {
  describe("merge", () => {
    it("merges alpha and persists its artifacts through git-repo", async () => {
      const goal = await makeBackendGoal("git-repo");
      try {
        await runKernelScenario(goal);
        await expectMergedStore(goal);
        await expectGoalReadable(goal);
        expect(
          goal.repo.git(["show", "factory/demo:alpha.txt"]).stdout.trim(),
        ).toBe("alpha");
        expectGitRepoLayout(goal);
      } finally {
        removeGoal(goal);
      }
    }, 60_000);
  });
});
