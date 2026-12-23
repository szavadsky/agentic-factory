import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import {
  type BackendGoal,
  bareFiles,
  bareGit,
  branchFiles,
  gitIn,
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

/**
 * Merged per-backend matrix (was store-backends-merge-{folder,same-repo,
 * git-repo}.test.ts, 3 full KERNEL0 launches, 97.7s). One full scenario
 * runs, on same-repo; the folder and git-repo deltas assert through
 * store-level writes, no launch. Assertion map:
 * - shared: alpha.txt on factory/demo, expectMergedStore (task, merge
 *   record, iteration summaries, metrics, derive done/2, no outside-change),
 *   expectGoalReadable -> full scenario below (same-repo).
 * - same-repo layout (committed artifacts, goal-branch landing, records
 *   outside the committed tree, private-free history, artifact commit
 *   subject) -> full scenario below, verbatim.
 * - folder layout (untracked artifacts, ignore rule, clean tree, private-
 *   free history, store reads) -> "folder delta" below; checks record +
 *   checksLog existence -> test/kernel/gate-handoff.test.ts (folder
 *   backend, dispatch-run checks) plus the merge record above.
 * - git-repo layout (goal in its own repo+remote, bare contents, records
 *   local, private-free bare+history, hosting repo clean/untracked,
 *   goalDir outside the repo, local remote, store checkout clean) ->
 *   "git-repo delta" below; store commit/push and local-only store ->
 *   test/kernel/store-backends-config.test.ts (cheap, per backend).
 * - landing, store-conflict, operator-edit -> their files unchanged
 *   (same-repo, already single-backend); multirepo-backend-real-e2e ->
 *   unchanged (git vs repo-xml task-tree backend, already launch-free
 *   phases, different axis from this artifact-backend matrix).
 */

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

const PLAN = "# Milestone 1 — files\n\n## alpha\nCreate alpha.txt.\n";
const ALPHA_TASK =
  "---\nslug: alpha\ntitle: Create alpha\n---\n\nCreate alpha.txt.\n";

/** Writes the scenario's artifacts through the store, no launch. */
async function writeScenarioArtifacts(goal: BackendGoal): Promise<void> {
  const store = createArtifactStore(tempGoalPaths(goal.repo), {});
  await store.writeFile("plan.md", PLAN);
  await store.writeFile("tasks/alpha.md", ALPHA_TASK);
  await store.writeFile("iterations/1/summary.md", "# Iteration 1\n");
  await store.writeFile("iterations/2/summary.md", "# Iteration 2\n");
}

/** The folder backend keeps everything untracked under its ignored root. */
async function expectFolderDelta(goal: BackendGoal): Promise<void> {
  await writeScenarioArtifacts(goal);
  expect(tracked(goal.repo, ".factory/artifacts")).toEqual([]);
  expect(privateHits(historyFiles(goal.repo))).toEqual([]);
  expect(goal.repo.git(["status", "--porcelain"]).stdout).toBe("");
  expect(
    fs.readFileSync(
      path.join(goal.repo.dir, ".factory/artifacts/.gitignore"),
      "utf8",
    ),
  ).toContain("*");
  // The store reads back what was written, through the folder records area.
  const store = createArtifactStore(tempGoalPaths(goal.repo), {});
  const task = await store.readTask("alpha");
  expect(task?.slug).toBe("alpha");
  const record = await store.records.append(
    { iteration: 1, step: "checks", round: 1, actor: "script", slug: "alpha" },
    { ok: true },
  );
  const listed = await store.listRecords();
  expect(
    listed.some((entry) => entry.slug === "alpha" && entry.step === "checks"),
  ).toBe(true);
  expect(fs.existsSync(store.records.checksLog(record))).toBe(true);
  expect(
    fs.readdirSync(goal.recordsDir).some((name) => /^\d{5}-/.test(name)),
  ).toBe(true);
}

/** The git-repo backend keeps the goal in its own repository and remote. */
async function expectGitRepoDelta(goal: BackendGoal): Promise<void> {
  await writeScenarioArtifacts(goal);
  const store = createArtifactStore(tempGoalPaths(goal.repo), {});
  await store.records.append(
    { iteration: 1, step: "merge", round: 1, actor: "script", slug: "alpha" },
    { ok: true },
  );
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
      // Full KERNEL0 launch with git repo and worktree can exceed 60 s under load.
    }, 180_000);

    it("keeps folder artifacts untracked and readable without a launch", async () => {
      const goal = await makeBackendGoal("folder");
      try {
        await expectFolderDelta(goal);
      } finally {
        removeGoal(goal);
      }
    }, 60_000);

    it("keeps git-repo artifacts in its own repo and remote without a launch", async () => {
      const goal = await makeBackendGoal("git-repo");
      try {
        await expectGitRepoDelta(goal);
      } finally {
        removeGoal(goal);
      }
    }, 60_000);
  });
});
