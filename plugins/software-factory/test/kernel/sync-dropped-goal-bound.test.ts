import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { droppedSyncDiff } from "../../src/kernel/integrate/preservation.js";
import { syncBranch } from "../../src/kernel/worktree/sync.js";
import { installGitCounter } from "../helpers/git-counter.js";
import { resolvedMerge } from "../helpers/resolved-merge.js";
import { syncBranchRuntime as runtimeFor } from "../helpers/sync-runtime.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

let repo: TmpRepo;

beforeEach(() => {
  repo = createTmpRepo();
});

afterEach(() => {
  repo.cleanup();
});

describe("syncBranch repeated dropped-goal judgment", () => {
  function judgmentSpawns(spawns: string[]): string[] {
    return spawns.filter(
      (line) =>
        line.includes(" merge-base ") ||
        line.includes(" ls-tree ") ||
        line.includes(" diff --name-status ") ||
        line.includes(" rev-list "),
    );
  }

  function commonAncestorSpawns(spawns: string[]): string[] {
    return spawns.filter(
      (line) =>
        line.includes(" merge-base ") && !line.includes("--is-ancestor"),
    );
  }

  function renameSpawns(spawns: string[]): string[] {
    return spawns.filter((line) => line.includes(" diff --name-status "));
  }

  function lsTreeSpawns(spawns: string[]): string[] {
    return spawns.filter((line) => line.includes(" ls-tree "));
  }

  it("does not re-spawn the judgment set on a repeated call over the same merge", async () => {
    const { wt, goalHead, resolution } = resolvedMerge(repo, "task\n");
    const counter = installGitCounter();
    try {
      const first = await syncBranch(runtimeFor("main", repo.dir), wt);
      expect(first).toEqual({
        kind: "dropped",
        head: goalHead,
        commit: resolution,
        paths: ["f.txt"],
      });
      expect(judgmentSpawns(counter.read()).length).toBeGreaterThan(0);
      counter.reset();
      const second = await syncBranch(runtimeFor("main", repo.dir), wt);
      expect(second).toEqual(first);
      expect(judgmentSpawns(counter.read())).toEqual([]);
    } finally {
      counter.restore();
    }
  }, 300_000);

  it("does not re-inventory judged merges after an unrelated follow-up commit", async () => {
    const { wt } = resolvedMerge(repo, "task\n");
    const counter = installGitCounter();
    try {
      const first = await syncBranch(runtimeFor("main", repo.dir), wt);
      expect(first.kind).toBe("dropped");
      fs.writeFileSync(path.join(wt, "fix.txt"), "follow-up\n");
      repo.git(["add", "fix.txt"], { cwd: wt });
      repo.git(["commit", "-m", "follow-up"], { cwd: wt });
      counter.reset();
      const second = await syncBranch(runtimeFor("main", repo.dir), wt);
      expect(second.kind).toBe("dropped");
      if (second.kind !== "dropped") return;
      expect(second.paths).toEqual(["f.txt"]);
      const spawns = counter.read();
      expect(commonAncestorSpawns(spawns)).toEqual([]);
      expect(renameSpawns(spawns)).toEqual([]);
      expect(lsTreeSpawns(spawns)).toHaveLength(2);
    } finally {
      counter.restore();
    }
  }, 300_000);

  it("does not re-inventory judged merges past 64 lineage-bringing merges", async () => {
    repo.writeFile("f.txt", "base\n");
    const base = repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    const chunks: string[] = [];
    const ident = "Factory Test <test@factory.local> 1700000000 +0000";
    for (let i = 1; i <= 66; i++) {
      const taskContent = `task-${i}\n`;
      const goalContent = `goal-${i}\n`;
      const taskBlobMark = 4001 + i;
      const goalBlobMark = 5001 + i;
      const taskMark = 1001 + i;
      const goalMark = 2001 + i;
      const resolutionMark = 3001 + i;
      const taskFrom = i === 1 ? base : `:${3000 + i}`;
      const goalFrom = i === 1 ? base : `:${2000 + i}`;
      const taskMessage = `task ${i}`;
      const goalMessage = `goal ${i}`;
      const resolutionMessage = `resolve ${i}`;
      chunks.push(
        `blob\nmark :${taskBlobMark}\ndata ${Buffer.byteLength(taskContent)}\n${taskContent}`,
      );
      chunks.push(
        `blob\nmark :${goalBlobMark}\ndata ${Buffer.byteLength(goalContent)}\n${goalContent}`,
      );
      chunks.push(
        `commit refs/heads/zz-sync-task\nmark :${taskMark}\nauthor ${ident}\ncommitter ${ident}\ndata ${Buffer.byteLength(taskMessage) + 1}\n${taskMessage}\nfrom ${taskFrom}\nM 100644 :${taskBlobMark} f.txt\n`,
      );
      chunks.push(
        `commit refs/heads/zz-sync-goal\nmark :${goalMark}\nauthor ${ident}\ncommitter ${ident}\ndata ${Buffer.byteLength(goalMessage) + 1}\n${goalMessage}\nfrom ${goalFrom}\nM 100644 :${goalBlobMark} f.txt\n`,
      );
      chunks.push(
        `commit refs/heads/zz-sync-task\nmark :${resolutionMark}\nauthor ${ident}\ncommitter ${ident}\ndata ${Buffer.byteLength(resolutionMessage) + 1}\n${resolutionMessage}\nfrom :${taskMark}\nmerge :${goalMark}\n`,
      );
    }
    execFileSync("git", ["fast-import", "--quiet"], {
      cwd: repo.dir,
      input: chunks.join(""),
    });
    const goalHead = repo
      .git(["rev-parse", "refs/heads/zz-sync-goal"])
      .stdout.trim();
    const resolution = repo
      .git(["rev-parse", "refs/heads/zz-sync-task"])
      .stdout.trim();
    repo.git(["reset", "--hard", goalHead]);
    repo.git(["reset", "--hard", resolution], { cwd: wt });
    const runtime = runtimeFor("main", repo.dir);
    const first = await syncBranch(runtime, wt);
    expect(first.kind).toBe("dropped");
    if (first.kind === "dropped") expect(first.paths).toEqual(["f.txt"]);
    const counter = installGitCounter();
    try {
      fs.writeFileSync(path.join(wt, "fix.txt"), "follow-up\n");
      repo.git(["add", "fix.txt"], { cwd: wt });
      repo.git(["commit", "-m", "follow-up"], { cwd: wt });
      counter.reset();
      const second = await syncBranch(runtime, wt);
      expect(second.kind).toBe("dropped");
      if (second.kind === "dropped") expect(second.paths).toEqual(["f.txt"]);
      const spawns = counter.read();
      expect(commonAncestorSpawns(spawns)).toEqual([]);
      expect(renameSpawns(spawns)).toEqual([]);
      expect(lsTreeSpawns(spawns)).toHaveLength(2);
    } finally {
      counter.restore();
    }
  }, 600_000);

  it("re-judges current once a later commit restores a flagged goal change", async () => {
    const { wt, goalHead } = resolvedMerge(repo, "task\n");
    const runtime = runtimeFor("main", repo.dir);
    const first = await syncBranch(runtime, wt);
    expect(first.kind).toBe("dropped");
    if (first.kind !== "dropped") return;
    expect(first.paths).toEqual(["f.txt"]);
    fs.writeFileSync(path.join(wt, "f.txt"), "goal\n");
    repo.git(["add", "f.txt"], { cwd: wt });
    repo.git(["commit", "-m", "restore goal change"], { cwd: wt });
    const restore = repo.git(["rev-parse", "HEAD"], { cwd: wt }).stdout.trim();
    const sync = await syncBranch(runtime, wt);
    expect(sync).toEqual({
      kind: "current",
      head: goalHead,
      commit: restore,
    });
  }, 300_000);

  it("re-judges current once a later goal head supersedes a flagged goal change", async () => {
    const { wt } = resolvedMerge(repo, "task\n");
    const runtime = runtimeFor("main", repo.dir);
    const first = await syncBranch(runtime, wt);
    expect(first.kind).toBe("dropped");
    if (first.kind !== "dropped") return;
    expect(first.paths).toEqual(["f.txt"]);
    repo.writeFile("f.txt", "task\n");
    const goalHead = repo.commit("goal adopts task f");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).toBe(0);
    const merged = repo.git(["rev-parse", "HEAD"], { cwd: wt }).stdout.trim();
    const sync = await syncBranch(runtime, wt);
    expect(sync).toEqual({
      kind: "current",
      head: goalHead,
      commit: merged,
    });
  }, 300_000);

  it("flags a diff newly dropped by a later sync merge after an earlier merge judged clean", async () => {
    const { wt } = resolvedMerge(repo, "goal\n");
    const first = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(first.kind).toBe("current");
    fs.writeFileSync(path.join(wt, "f.txt"), "task-newer\n");
    repo.git(["add", "f.txt"], { cwd: wt });
    repo.git(["commit", "-m", "task newer change"], { cwd: wt });
    repo.writeFile("f.txt", "goal-newer\n");
    const goalHead = repo.commit("goal newer change");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).not.toBe(0);
    fs.writeFileSync(path.join(wt, "f.txt"), "task-newer\n");
    repo.git(["add", "f.txt"], { cwd: wt });
    repo.git(["commit", "-m", "resolve keeping task newer"], { cwd: wt });
    const resolution2 = repo
      .git(["rev-parse", "HEAD"], { cwd: wt })
      .stdout.trim();
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync).toEqual({
      kind: "dropped",
      head: goalHead,
      commit: resolution2,
      paths: ["f.txt"],
    });
  }, 300_000);
});

describe("syncBranch on an empty-inventory merge with unreadable evidence", () => {
  it("flags dropped with detail instead of current when the result tree cannot be inventoried", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.commit("base");
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    fs.writeFileSync(path.join(wt, "f.txt"), "task\n");
    repo.git(["add", "f.txt"], { cwd: wt });
    repo.git(["commit", "-m", "task change"], { cwd: wt });
    const taskParent = repo
      .git(["rev-parse", "HEAD"], { cwd: wt })
      .stdout.trim();
    repo.writeFile("f.txt", "goal\n");
    repo.commit("goal change");
    repo.writeFile("f.txt", "base\n");
    const goalHead = repo.commit("goal reverts to base");
    const merge = repo.git(["merge", "main"], { cwd: wt, allowFail: true });
    expect(merge.code).toBe(0);
    const resolution = repo
      .git(["rev-parse", "HEAD"], { cwd: wt })
      .stdout.trim();
    // The goal parent carries no net change against the merge base, so the
    // inventory is empty; readable evidence resolves to nothing dropped.
    await expect(
      droppedSyncDiff(repo.dir, taskParent, goalHead, goalHead, resolution),
    ).resolves.toEqual([]);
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
    await expect(
      droppedSyncDiff(repo.dir, taskParent, goalHead, goalHead, resolution),
    ).rejects.toThrow();
    const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
    expect(sync.kind).toBe("dropped");
    if (sync.kind !== "dropped") return;
    expect(sync.head).toBe(goalHead);
    expect(sync.paths).toEqual([]);
    expect(sync.detail).toBeDefined();
  }, 300_000);
});
