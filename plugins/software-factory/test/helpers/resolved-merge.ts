import fs from "node:fs";
import path from "node:path";
import type { TmpRepo } from "./tmp-repo.js";

/**
 * Base `f.txt`, a task commit and a goal commit editing the same line, then a
 * merge in the task worktree resolved by keeping `resolved` as the whole file
 * content. Returns the worktree, the goal head and the resolution commit:
 * the resolution contains the goal head as its second parent either way.
 */
export function resolvedMerge(
  repo: TmpRepo,
  resolved: string,
): { wt: string; goalHead: string; resolution: string } {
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
  if (merge.code === 0) throw new Error("expected the sync merge to conflict");
  fs.writeFileSync(path.join(wt, "f.txt"), resolved);
  repo.git(["add", "f.txt"], { cwd: wt });
  repo.git(["commit", "-m", "resolve merge"], { cwd: wt });
  const resolution = repo.git(["rev-parse", "HEAD"], { cwd: wt }).stdout.trim();
  return { wt, goalHead, resolution };
}
