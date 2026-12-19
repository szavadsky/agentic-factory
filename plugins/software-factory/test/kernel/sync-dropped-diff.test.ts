import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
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
