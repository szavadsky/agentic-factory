import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { mergeTask } from "../../src/kernel/integrate/merge-task.js";
import { spikeReportPath } from "../../src/kernel/spike-report.js";
import {
  ensureTaskWorktree,
  reclaimTaskTree,
  taskBranchName,
  taskWorktreesRoot,
} from "../../src/kernel/worktree.js";
import { driveAction, terminalRecord } from "./drive-action.js";
import { task } from "./helpers.js";
import {
  branchTips,
  makeRepoSetRuntime,
  makeWorkspace,
  prepareApprovedTask,
  taskStateOf,
} from "./multirepo-landing-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

const posixOnly = process.platform !== "win32" ? it : it.skip;

describe("reclaim wiring at terminal facts", () => {
  it("reclaims the tree at the spike finish action", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "reclaim-demo" });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("probe", { kind: "spike", flow: "spike" });
      await writeTask(runtime, file);
      const wt = taskWorktreesRoot(runtime, "probe");
      repo.createWorktree(`factory-task/${goal}/probe`, wt);
      const reportFile = path.join(wt, spikeReportPath("probe"));
      fs.mkdirSync(path.dirname(reportFile), { recursive: true });
      fs.writeFileSync(reportFile, "# Finding\nOne copy.\n", "utf8");
      repo.git(["add", "-A"], { cwd: wt });
      repo.git(["commit", "-m", "spike report"], { cwd: wt });
      const after = await driveAction(runtime, file, {
        kind: "finish",
        slug: "probe",
      });
      expect(after.status).toBe("finished");
      expect(fs.existsSync(wt)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  posixOnly(
    "retries the failed repo at the next terminal fact after its sibling succeeds",
    async () => {
      const { projects, goal } = makeWorkspace(2, [
        { id: "noop", command: "true" },
      ]);
      const warnings: string[] = [];
      let warn: ReturnType<typeof spyOn> | undefined;
      let blockedTree = "";
      try {
        const runtime = await makeRepoSetRuntime(projects, goal);
        // Exercise the kernel reclaim loop over both repos, not the
        // backend seam this workspace otherwise selects.
        runtime.configs.repo.gitBackEnd = "git";
        const file = task("doomed");
        await writeTask(runtime, file);
        const ensured = await ensureTaskWorktree(runtime, file);
        expect(ensured.error).toBeUndefined();
        const wt0 = ensured.repos[0]!.path;
        const wt1 = ensured.repos[1]!.path;
        await terminalRecord(runtime, "doomed", "merge");
        await writeTask(runtime, task("other"));
        await terminalRecord(runtime, "other", "cancel");

        warn = spyOn(console, "warn").mockImplementation(
          (...args: unknown[]) => {
            warnings.push(args.map(String).join(" "));
          },
        );
        blockedTree = wt0;
        fs.chmodSync(blockedTree, 0o555);
        const removed = await reclaimTaskTree(runtime, "doomed");
        expect(removed).toHaveLength(1);
        expect(fs.existsSync(wt1)).toBe(false);
        expect(fs.existsSync(wt0)).toBe(true);
        const reported = () =>
          warnings.filter((line) => line.includes("doomed")).length;
        expect(reported()).toBe(1);

        // The next terminal fact retries repo 0 while it still fails: no
        // throw and no second report.
        expect(await reclaimTaskTree(runtime, "other")).toEqual([]);
        expect(fs.existsSync(wt0)).toBe(true);
        expect(reported()).toBe(1);

        // Writable again: the next terminal fact's retry removes repo 0's
        // tree. Before the slug-level accounting fix, repo 1's success
        // cleared the failed entry and this retry never happened.
        fs.chmodSync(blockedTree, 0o755);
        blockedTree = "";
        const retried = await reclaimTaskTree(runtime, "other");
        expect(retried).toHaveLength(1);
        expect(fs.existsSync(wt0)).toBe(false);
        expect(reported()).toBe(1);
      } finally {
        warn?.mockRestore();
        if (blockedTree && fs.existsSync(blockedTree))
          fs.chmodSync(blockedTree, 0o755);
        for (const repo of projects) cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it("reclaims backend-seam trees at the merge terminal fact", async () => {
    const { projects, goal } = makeWorkspace(2, [
      { id: "noop", command: "true" },
    ]);
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const { file, ensured } = await prepareApprovedTask(
        runtime,
        projects,
        "alpha",
        true,
      );
      const paths = ensured.repos.map((entry) => entry.path);
      for (const treePath of paths) expect(fs.existsSync(treePath)).toBe(true);
      const branch = taskBranchName(runtime, "alpha");
      const tips = branchTips(projects, branch);
      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "alpha"));
      expect((await taskStateOf(runtime, "alpha")).status).toBe("merged");
      for (const treePath of paths) expect(fs.existsSync(treePath)).toBe(false);
      expect(branchTips(projects, branch)).toEqual(tips);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
    }
  }, 90_000);
});
