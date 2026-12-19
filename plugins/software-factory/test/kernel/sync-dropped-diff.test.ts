import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { droppedSyncDiff } from "../../src/kernel/integrate/preservation.js";
import { recordSyncConflict } from "../../src/kernel/flow-sync.js";
import { syncBranch } from "../../src/kernel/worktree/sync.js";
import { syncBranchRuntime as runtimeFor } from "../helpers/sync-runtime.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

let repo: TmpRepo;

beforeEach(() => {
  repo = createTmpRepo();
});

afterEach(() => {
  repo.cleanup();
});

/**
 * Base `f.txt`, a task commit and a goal commit editing the same line, then a
 * merge in the task worktree resolved by keeping `resolved` as the whole file
 * content. Returns the worktree, the goal head and the resolution commit:
 * the resolution contains the goal head as its second parent either way.
 */
function resolvedMerge(resolved: string): {
  wt: string;
  goalHead: string;
  resolution: string;
} {
  repo.writeFile("f.txt", "base\n");
  repo.commit("base");
  repo.createBranch("task");
  const wt = repo.createWorktree("task");
  fs.writeFileSync(path.join(wt, "f.txt"), "task\n");
  repo.git(["add", "f.txt"], { cwd: wt });
  repo.git(["commit", "-m", "task change"], { cwd: wt });
  repo.writeFile("f.txt", "goal\n");
  const goalHead = repo.commit("goal change");
  const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
  expect(merge.code).not.toBe(0);
  fs.writeFileSync(path.join(wt, "f.txt"), resolved);
  repo.git(["add", "f.txt"], { cwd: wt });
  repo.git(["commit", "-m", "resolve merge"], { cwd: wt });
  const resolution = repo.git(["rev-parse", "HEAD"], { cwd: wt }).stdout.trim();
  return { wt, goalHead, resolution };
}

describe("syncBranch on a resolution merge that contains the goal head", () => {
  it("flags the goal change the resolution dropped, judged on the merge parents", async () => {
    const { wt, goalHead, resolution } = resolvedMerge("task\n");
    // The resolution carries the goal head in its ancestry, so a plain
    // ancestor check reads the branch as current; the parents check sees
    // the goal side's f.txt change never reached the result.
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync).toEqual({
      kind: "dropped",
      head: goalHead,
      commit: resolution,
      paths: ["f.txt"],
    });
  }, 300_000);

  it("stays current when the resolution kept the goal change", async () => {
    const { wt, goalHead, resolution } = resolvedMerge("goal\n");
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync).toEqual({
      kind: "current",
      head: goalHead,
      commit: resolution,
    });
  }, 300_000);

  it("stays current when the resolution blends both sides", async () => {
    repo.writeFile("f.txt", "a\nmid\nc\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    fs.writeFileSync(path.join(wt, "f.txt"), "a\ntask\nc\n");
    repo.git(["add", "f.txt"], { cwd: wt });
    repo.git(["commit", "-m", "task change"], { cwd: wt });
    repo.writeFile("f.txt", "a\ngoal\nc\n");
    const goalHead = repo.commit("goal change");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).not.toBe(0);
    fs.writeFileSync(path.join(wt, "f.txt"), "a\ntask+goal\nc\n");
    repo.git(["add", "f.txt"], { cwd: wt });
    repo.git(["commit", "-m", "resolve blending both"], { cwd: wt });
    const resolution = repo
      .git(["rev-parse", "HEAD"], { cwd: wt })
      .stdout.trim();
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync).toEqual({
      kind: "current",
      head: goalHead,
      commit: resolution,
    });
  }, 300_000);

  it("stays current when a clean auto-merge keeps a goal change beside the conflict", async () => {
    repo.writeFile("f.txt", "a\nmid\nc\n");
    repo.writeFile("g.txt", "1\n2\n3\n4\n5\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    fs.writeFileSync(path.join(wt, "f.txt"), "a\ntask\nc\n");
    fs.writeFileSync(path.join(wt, "g.txt"), "1\n2\n3\n4\ntask5\n");
    repo.git(["add", "f.txt", "g.txt"], { cwd: wt });
    repo.git(["commit", "-m", "task change"], { cwd: wt });
    repo.writeFile("f.txt", "a\ngoal\nc\n");
    repo.writeFile("g.txt", "goal1\n2\n3\n4\n5\n");
    const goalHead = repo.commit("goal change");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).not.toBe(0);
    fs.writeFileSync(path.join(wt, "f.txt"), "a\ngoal\nc\n");
    repo.git(["add", "f.txt", "g.txt"], { cwd: wt });
    repo.git(["commit", "-m", "resolve f with goal side"], { cwd: wt });
    const resolution = repo
      .git(["rev-parse", "HEAD"], { cwd: wt })
      .stdout.trim();
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync).toEqual({
      kind: "current",
      head: goalHead,
      commit: resolution,
    });
  }, 300_000);

  it("still flags a dropped resolution merge followed by another commit", async () => {
    const { wt, goalHead } = resolvedMerge("task\n");
    fs.writeFileSync(path.join(wt, "fix.txt"), "follow-up\n");
    repo.git(["add", "fix.txt"], { cwd: wt });
    repo.git(["commit", "-m", "follow-up"], { cwd: wt });
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync.kind).toBe("dropped");
    if (sync.kind !== "dropped") return;
    expect(sync.head).toBe(goalHead);
    expect(sync.paths).toEqual(["f.txt"]);
  }, 300_000);

  it("stays current once a later commit restores the dropped goal change", async () => {
    const { wt, goalHead } = resolvedMerge("task\n");
    fs.writeFileSync(path.join(wt, "f.txt"), "goal\n");
    repo.git(["add", "f.txt"], { cwd: wt });
    repo.git(["commit", "-m", "restore goal change"], { cwd: wt });
    const restore = repo.git(["rev-parse", "HEAD"], { cwd: wt }).stdout.trim();
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync).toEqual({
      kind: "current",
      head: goalHead,
      commit: restore,
    });
  }, 300_000);

  it("still flags a dropped resolution merge followed by a merge that already contains the goal head", async () => {
    const { wt, goalHead, resolution } = resolvedMerge("task\n");
    repo.createBranch("feature");
    const featureWt = repo.createWorktree("feature");
    repo.git(["reset", "--hard", resolution], { cwd: featureWt });
    fs.writeFileSync(path.join(featureWt, "feature.txt"), "feature\n");
    repo.git(["add", "feature.txt"], { cwd: featureWt });
    repo.git(["commit", "-m", "feature change"], { cwd: featureWt });
    fs.writeFileSync(path.join(wt, "task2.txt"), "task2\n");
    repo.git(["add", "task2.txt"], { cwd: wt });
    repo.git(["commit", "-m", "task2 change"], { cwd: wt });
    const merge = repo.git(["merge", "feature"], {
      cwd: wt,
      allowFail: true,
    });
    expect(merge.code).toBe(0);
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync.kind).toBe("dropped");
    if (sync.kind !== "dropped") return;
    expect(sync.head).toBe(goalHead);
    expect(sync.paths).toEqual(["f.txt"]);
  }, 300_000);

  it("still flags an earlier dropped resolution merge after a later clean goal head", async () => {
    const { wt } = resolvedMerge("task\n");
    repo.writeFile("h.txt", "h\n");
    const goalHead = repo.commit("goal h change");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).toBe(0);
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync.kind).toBe("dropped");
    if (sync.kind !== "dropped") return;
    expect(sync.head).toBe(goalHead);
    expect(sync.paths).toEqual(["f.txt"]);
  }, 300_000);

  it("stays current when a later goal head supersedes the dropped change with the task entry", async () => {
    const { wt } = resolvedMerge("task\n");
    repo.writeFile("f.txt", "task\n");
    const goalHead = repo.commit("goal adopts task f");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).toBe(0);
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync.kind).toBe("current");
    if (sync.kind !== "current") return;
    expect(sync.head).toBe(goalHead);
  }, 300_000);

  it("stays current when a later goal head supersedes a dropped goal-added path with the task entry", async () => {
    repo.writeFile("seed.txt", "seed\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    fs.writeFileSync(path.join(wt, "g.txt"), "task-g\n");
    repo.git(["add", "g.txt"], { cwd: wt });
    repo.git(["commit", "-m", "task adds g"], { cwd: wt });
    repo.writeFile("g.txt", "goal-g\n");
    repo.commit("goal adds g");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).not.toBe(0);
    fs.writeFileSync(path.join(wt, "g.txt"), "task-g\n");
    repo.git(["add", "g.txt"], { cwd: wt });
    repo.git(["commit", "-m", "resolve keeping task g"], { cwd: wt });
    repo.writeFile("g.txt", "task-g\n");
    const goalHead = repo.commit("goal adopts task g");
    const merge2 = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge2.code).toBe(0);
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync.kind).toBe("current");
    if (sync.kind !== "current") return;
    expect(sync.head).toBe(goalHead);
  }, 300_000);

  it("flags a goal-added path the resolution dropped", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    fs.writeFileSync(path.join(wt, "f.txt"), "task\n");
    repo.git(["add", "f.txt"], { cwd: wt });
    repo.git(["commit", "-m", "task change"], { cwd: wt });
    repo.writeFile("f.txt", "goal\n");
    repo.writeFile("new.txt", "new\n");
    const goalHead = repo.commit("goal change");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).not.toBe(0);
    fs.writeFileSync(path.join(wt, "f.txt"), "goal\n");
    fs.rmSync(path.join(wt, "new.txt"), { force: true });
    repo.git(["add", "-A"], { cwd: wt });
    repo.git(["commit", "-m", "resolve merge dropping new.txt"], { cwd: wt });
    const resolution = repo
      .git(["rev-parse", "HEAD"], { cwd: wt })
      .stdout.trim();
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync).toEqual({
      kind: "dropped",
      head: goalHead,
      commit: resolution,
      paths: ["new.txt"],
    });
  }, 300_000);

  it("stays current when both sides added the same path", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    fs.writeFileSync(path.join(wt, "f.txt"), "task\n");
    fs.writeFileSync(path.join(wt, "new.txt"), "new\n");
    repo.git(["add", "f.txt", "new.txt"], { cwd: wt });
    repo.git(["commit", "-m", "task change"], { cwd: wt });
    repo.writeFile("f.txt", "goal\n");
    repo.writeFile("new.txt", "new\n");
    const goalHead = repo.commit("goal change");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).not.toBe(0);
    fs.writeFileSync(path.join(wt, "f.txt"), "goal\n");
    repo.git(["add", "-A"], { cwd: wt });
    repo.git(["commit", "-m", "resolve merge keeping new.txt"], { cwd: wt });
    const resolution = repo
      .git(["rev-parse", "HEAD"], { cwd: wt })
      .stdout.trim();
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync).toEqual({
      kind: "current",
      head: goalHead,
      commit: resolution,
    });
  }, 300_000);

  it("stays current on a clean merge of the goal head", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    fs.writeFileSync(path.join(wt, "task.txt"), "task\n");
    repo.git(["add", "task.txt"], { cwd: wt });
    repo.git(["commit", "-m", "task change"], { cwd: wt });
    repo.writeFile("goal.txt", "goal\n");
    const goalHead = repo.commit("goal change");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).toBe(0);
    const resolution = repo
      .git(["rev-parse", "HEAD"], { cwd: wt })
      .stdout.trim();
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync).toEqual({
      kind: "current",
      head: goalHead,
      commit: resolution,
    });
  }, 300_000);
});

describe("droppedSyncDiff on a tree larger than the bounded capture", () => {
  function largeCommits(): {
    taskParent: string;
    goalHead: string;
    droppedResult: string;
    completeResult: string;
  } {
    const indexPath = path.join(repo.dir, ".large-tree-index");
    const run = (args: string[], input?: string): string =>
      execFileSync("git", args, {
        cwd: repo.dir,
        encoding: "utf8",
        env: { ...process.env, GIT_INDEX_FILE: indexPath },
        input,
      }).trim();
    const blob = (content: string) =>
      run(["hash-object", "-w", "--stdin"], content);
    const baseBlob = blob("base\n");
    const taskBlob = blob("task\n");
    const addedBlob = blob("goal-added\n");
    const buildTree = (opts: {
      taskChange: boolean;
      goalAddition: boolean;
    }): string => {
      fs.rmSync(indexPath, { force: true });
      const lines: string[] = [];
      for (let i = 0; i < 24000; i++) {
        if (opts.goalAddition && i === 12000) {
          lines.push(`100644 ${addedBlob}\tdir/file-12000-added.txt`);
        }
        const name = `dir/file-${String(i).padStart(5, "0")}.txt`;
        const entryBlob = opts.taskChange && i === 0 ? taskBlob : baseBlob;
        lines.push(`100644 ${entryBlob}\t${name}`);
      }
      run(["update-index", "--index-info"], `${lines.join("\n")}\n`);
      return run(["write-tree"]);
    };
    const commit = (tree: string, parents: string[], message: string): string =>
      run([
        "commit-tree",
        tree,
        ...parents.flatMap((parent) => ["-p", parent]),
        "-m",
        message,
      ]);
    const base = commit(
      buildTree({ taskChange: false, goalAddition: false }),
      [],
      "base",
    );
    const taskTree = buildTree({
      taskChange: true,
      goalAddition: false,
    });
    const taskParent = commit(taskTree, [base], "task change");
    const goalHead = commit(
      buildTree({ taskChange: false, goalAddition: true }),
      [base],
      "goal change",
    );
    const droppedResult = commit(
      taskTree,
      [taskParent, goalHead],
      "resolve merge dropping goal addition",
    );
    const completeResult = commit(
      buildTree({ taskChange: true, goalAddition: true }),
      [taskParent, goalHead],
      "resolve merge keeping goal addition",
    );
    fs.rmSync(indexPath, { force: true });
    return { taskParent, goalHead, droppedResult, completeResult };
  }

  it("catches a dropped middle addition in a 24000-entry tree", async () => {
    const { taskParent, goalHead, droppedResult } = largeCommits();
    await expect(
      droppedSyncDiff(repo.dir, taskParent, goalHead, goalHead, droppedResult),
    ).resolves.toEqual(["dir/file-12000-added.txt"]);
  }, 300_000);

  it("passes a complete result for a 24000-entry tree", async () => {
    const { taskParent, goalHead, completeResult } = largeCommits();
    await expect(
      droppedSyncDiff(repo.dir, taskParent, goalHead, goalHead, completeResult),
    ).resolves.toEqual([]);
  }, 300_000);

  it("rejects on a bogus taskParent", async () => {
    const { goalHead, droppedResult } = largeCommits();
    await expect(
      droppedSyncDiff(
        repo.dir,
        "0000000000000000000000000000000000000000",
        goalHead,
        goalHead,
        droppedResult,
      ),
    ).rejects.toThrow();
  }, 300_000);

  it("rejects on a bogus result", async () => {
    const { taskParent, goalHead } = largeCommits();
    await expect(
      droppedSyncDiff(
        repo.dir,
        taskParent,
        goalHead,
        goalHead,
        "0000000000000000000000000000000000000000",
      ),
    ).rejects.toThrow();
  }, 300_000);
});

describe("syncBranch when the resolution tree cannot be inventoried", () => {
  it("flags dropped with empty paths instead of current or throwing", async () => {
    const { wt, goalHead, resolution } = resolvedMerge("task\n");
    const tree = repo.git(["rev-parse", `${resolution}^{tree}`]).stdout.trim();
    const objectPath = path.join(
      repo.dir,
      ".git",
      "objects",
      tree.slice(0, 2),
      tree.slice(2),
    );
    fs.chmodSync(objectPath, 0o644);
    fs.writeFileSync(objectPath, "corrupt-not-a-git-object\n");
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync.kind).toBe("dropped");
    if (sync.kind !== "dropped") return;
    expect(sync.head).toBe(goalHead);
    expect(sync.paths).toEqual([]);
  }, 300_000);
});

describe("recordSyncConflict display bounds", () => {
  function fakeRuntime() {
    const ends: Array<{ cause: { kind: string; detail: string } }> = [];
    const runtime = {
      store: {
        appendRecord: async (
          _meta: unknown,
          end: { cause: { kind: string; detail: string } },
        ) => {
          ends.push(end);
        },
      },
    } as unknown as Parameters<typeof recordSyncConflict>[0];
    return { runtime, ends };
  }
  const meta = {
    slug: "qa-test",
    iteration: 1,
    round: 1,
    revision: 1,
  } as unknown as Parameters<typeof recordSyncConflict>[1];
  it("bounds the paths shown in the recorded cause detail", async () => {
    const { runtime, ends } = fakeRuntime();
    const paths = Array.from(
      { length: 25 },
      (_, i) => `p${String(i + 1).padStart(2, "0")}`,
    );
    await recordSyncConflict(runtime, meta, paths);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.cause.detail).toContain("p20");
    expect(ends[0]!.cause.detail).toContain("+5 more");
    expect(ends[0]!.cause.detail).not.toContain("p21");
  });
  it("keeps the detail in the recorded cause when paths is empty", async () => {
    const { runtime, ends } = fakeRuntime();
    const detail = "git ls-tree -r -z abc failed (exit 128)";
    await recordSyncConflict(runtime, meta, [], detail);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.cause.detail).toContain(detail);
  });
});
