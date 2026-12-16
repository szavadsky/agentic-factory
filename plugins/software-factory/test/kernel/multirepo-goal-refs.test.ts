import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import { preflight } from "../../src/kernel/preflight.js";
import { prepareIntegrationCheckout } from "../../src/kernel/worktree.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import {
  commitOnBranch,
  headOf,
  makeRepoSetRuntime,
  makeWorkspace,
  prepareApprovedTask,
  runChecksFor,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

const hasRef = (repo: TmpRepo, branch: string): boolean =>
  repo.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    allowFail: true,
  }).code === 0;

describe("multi-repo goal refs", () => {
  it("sets up the goal ref in every sibling, lands in one, and recovers a deleted ref on relaunch", async () => {
    const { projects, goal } = makeWorkspace(3, [
      { id: "green", command: "true" },
    ]);
    const [, first, second] = projects as [TmpRepo, TmpRepo, TmpRepo];
    try {
      const branch = `factory/${goal}`;
      expect(hasRef(first, branch)).toBe(false);
      expect(hasRef(second, branch)).toBe(false);

      const runtime = await makeRepoSetRuntime(projects, goal);
      for (const repo of projects) expect(hasRef(repo, branch)).toBe(true);
      expect(headOf(first, branch)).toBe(headOf(first, "main"));

      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "alpha",
        true,
      );
      expect(ensured.repos).toHaveLength(3);
      await runChecksFor(runtime, file, ensured.path);
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "alpha"));
      for (const repo of projects)
        expect(headOf(repo, branch)).not.toBe(headOf(repo, "main"));
      const merge = (await runtime.store.listRecords()).find(
        (record) => record.step === "merge",
      );
      expect(merge?.refMoves?.map((move) => move.repoRoot)).toContain(
        runtime.repoPaths[1]!.repoRoot,
      );

      // A relaunch: one sibling lost its ref, another's moved past its base.
      const moved = commitOnBranch(
        first,
        branch,
        "later.txt",
        "later\n",
        "later",
      );
      second.git([
        "worktree",
        "remove",
        "--force",
        runtime.repoPaths[2]!.goalCheckout,
      ]);
      second.git(["branch", "-D", branch]);
      expect(hasRef(second, branch)).toBe(false);
      const checked = await preflight({
        configs: runtime.configs,
        paths: runtime.paths,
        repoPaths: runtime.repoPaths,
        store: runtime.store,
        harnesses: new Map([
          ["fake", new FakeHarness({ id: "fake", probe: { effort: ["low"] } })],
        ]),
      });
      expect(await checked.bases).toHaveLength(3);
      expect(hasRef(second, branch)).toBe(true);
      expect(headOf(second, branch)).toBe(headOf(second, "main"));
      const baselines = (await runtime.store.listRecords()).filter(
        (record) => record.step === "baseline",
      );
      expect(baselines.map((record) => record.base).slice(-2)).toEqual([
        moved,
        headOf(second, branch),
      ]);
      await prepareIntegrationCheckout(runtime);
      expect(headOf(first, branch)).toBe(moved);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);
});
