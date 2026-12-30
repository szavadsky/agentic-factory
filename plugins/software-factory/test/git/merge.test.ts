import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { commitAll } from "../../src/core/git/commit.js";
import { git } from "../../src/core/git/exec.js";
import {
  hasConflictMarkers,
  unmergedFiles,
  WorktreeConflictError,
} from "../../src/core/git/merge.js";
import { Repo } from "../../src/core/git/repo.js";
import { mergeRef } from "../../src/kernel/worktree.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

describe("Merge conflict detection (§7)", () => {
  let tmpRepo: TmpRepo;
  let wtRoot: string;
  let repo: Repo;

  beforeEach(() => {
    tmpRepo = createTmpRepo();
    wtRoot = makeTmp("factory-wt-merge-");
    repo = new Repo({
      mainRoot: tmpRepo.dir,
      worktreeRoot: wtRoot,
      identity: { name: "Merge Tester", email: "merge@factory.local" },
    });
  });

  afterEach(() => {
    tmpRepo.cleanup();
    if (fs.existsSync(wtRoot)) {
      removeTreeSync(wtRoot);
    }
  });

  it("unmergedFiles and hasConflictMarkers report a real merge conflict until it is resolved", async () => {
    await conflictLifecycle(repo, wtRoot);
  });

  it("hasConflictMarkers ignores legitimate ======= lines in merge-touched files", async () => {
    const scope = await markerTaskPart1(repo, wtRoot);
    await markerTaskPart2(repo, scope);
  });

  it("commitAll refuses a worktree with unmerged entries and names the paths", async () => {
    const { child } = await conflictedChild(repo, wtRoot);
    expect(await unmergedFiles(child.path)).toEqual(["conflict.txt"]);
    const headBefore = (
      await git(child.path, ["rev-parse", "HEAD"])
    ).stdout.trim();

    let caught: unknown;
    try {
      await commitAll(repo, child.path, "feat: should be refused");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(WorktreeConflictError);
    expect((caught as Error).message).toContain("unmerged index entries");
    expect((caught as Error).message).toContain("conflict.txt");
    const headAfter = (
      await git(child.path, ["rev-parse", "HEAD"])
    ).stdout.trim();
    expect(headAfter).toBe(headBefore);
    expect(await unmergedFiles(child.path)).toEqual(["conflict.txt"]);
  });

  it("commitAll refuses staged conflict markers and commits a clean resolution", async () => {
    const { child } = await conflictedChild(repo, wtRoot);
    fs.writeFileSync(
      path.join(child.path, "conflict.txt"),
      "<<<<<<< HEAD\nstaged line\n=======\nparent line\n>>>>>>> topic/conflict-task\n",
      "utf8",
    );
    await git(child.path, ["add", "--", "conflict.txt"]);
    const headBefore = (
      await git(child.path, ["rev-parse", "HEAD"])
    ).stdout.trim();

    let caught: unknown;
    try {
      await commitAll(repo, child.path, "feat: should be refused");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(WorktreeConflictError);
    expect((caught as Error).message).toContain("files with conflict markers");
    expect((caught as Error).message).toContain("conflict.txt");
    const headAfterRefusal = (
      await git(child.path, ["rev-parse", "HEAD"])
    ).stdout.trim();
    expect(headAfterRefusal).toBe(headBefore);

    fs.writeFileSync(
      path.join(child.path, "conflict.txt"),
      "resolved line\n",
      "utf8",
    );
    const sha = await commitAll(repo, child.path, "feat: resolve conflict");
    expect(sha).not.toBeNull();
    expect(await unmergedFiles(child.path)).toEqual([]);
    expect(await hasConflictMarkers(child.path)).toEqual([]);
  });

  it("mergeRef refuses a conflicted worktree instead of merging", async () => {
    const { parent, child } = await conflictedChild(repo, wtRoot);
    const headBefore = (
      await git(child.path, ["rev-parse", "HEAD"])
    ).stdout.trim();

    let caught: unknown;
    try {
      await mergeRef(child.path, parent.branch, undefined);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(WorktreeConflictError);
    expect((caught as Error).message).toContain("unmerged index entries");
    expect((caught as Error).message).toContain("conflict.txt");
    const headAfter = (
      await git(child.path, ["rev-parse", "HEAD"])
    ).stdout.trim();
    expect(headAfter).toBe(headBefore);
  });
});

async function addWorktree(
  repo: Repo,
  wtRoot: string,
  branch: string,
  startPoint = "HEAD",
): Promise<{ branch: string; path: string }> {
  const wtPath = path.join(wtRoot, branch.replace(/[^A-Za-z0-9._-]+/g, "_"));
  await git(repo.mainRoot, [
    "worktree",
    "add",
    "-b",
    branch,
    wtPath,
    startPoint,
  ]);
  return { branch, path: wtPath };
}

async function conflictedChild(
  repo: Repo,
  wtRoot: string,
): Promise<{
  parent: Awaited<ReturnType<typeof addWorktree>>;
  child: Awaited<ReturnType<typeof addWorktree>>;
}> {
  const parent = await addWorktree(repo, wtRoot, "topic/conflict-task");

  fs.writeFileSync(
    path.join(parent.path, "conflict.txt"),
    "base line\n",
    "utf8",
  );
  await commitAll(repo, parent.path, "feat: add base conflict file");

  const child = await addWorktree(
    repo,
    wtRoot,
    "topic/conflict-task--item-conflict",
    parent.branch,
  );

  fs.writeFileSync(
    path.join(parent.path, "conflict.txt"),
    "parent line\n",
    "utf8",
  );
  await commitAll(repo, parent.path, "feat: parent edit");

  fs.writeFileSync(
    path.join(child.path, "conflict.txt"),
    "child line\n",
    "utf8",
  );
  await commitAll(repo, child.path, "feat: child edit");

  const merge = await git(child.path, ["merge", "--no-edit", parent.branch], {
    allowFail: true,
  });
  expect(merge.code).not.toBe(0);

  return { parent, child };
}

async function conflictLifecycle(repo: Repo, wtRoot: string): Promise<void> {
  const parent = await addWorktree(repo, wtRoot, "topic/conflict-task");

  fs.writeFileSync(
    path.join(parent.path, "conflict.txt"),
    "base line\n",
    "utf8",
  );
  await commitAll(repo, parent.path, "feat: add base conflict file");

  const child = await addWorktree(
    repo,
    wtRoot,
    "topic/conflict-task--item-conflict",
    parent.branch,
  );

  fs.writeFileSync(
    path.join(parent.path, "conflict.txt"),
    "parent line\n",
    "utf8",
  );
  await commitAll(repo, parent.path, "feat: parent edit");

  fs.writeFileSync(
    path.join(child.path, "conflict.txt"),
    "child line\n",
    "utf8",
  );
  await commitAll(repo, child.path, "feat: child edit");

  const merge = await git(child.path, ["merge", "--no-edit", parent.branch], {
    allowFail: true,
  });
  expect(merge.code).not.toBe(0);

  expect(await unmergedFiles(child.path)).toEqual(["conflict.txt"]);
  expect(await hasConflictMarkers(child.path)).toEqual(["conflict.txt"]);

  // Staging the resolution clears the unmerged entry; the merge-touched file
  // is still scanned but no longer carries a marker pair.
  fs.writeFileSync(
    path.join(child.path, "conflict.txt"),
    "resolved line\n",
    "utf8",
  );
  await git(child.path, ["add", "--", "conflict.txt"]);
  expect(await unmergedFiles(child.path)).toEqual([]);
  expect(await hasConflictMarkers(child.path)).toEqual([]);
}

async function markerTaskPart1(repo: Repo, wtRoot: string) {
  const parent = await addWorktree(repo, wtRoot, "topic/marker-task");

  // Tracked file with a legitimate 7-equals separator line (RST heading).
  fs.writeFileSync(
    path.join(parent.path, "doc.rst"),
    "Title\n=======\n\nBody text\n",
    "utf8",
  );
  await commitAll(repo, parent.path, "feat: add doc");

  const child = await addWorktree(
    repo,
    wtRoot,
    "topic/marker-task--item-marker",
    parent.branch,
  );

  // Touch the doc on the parent side so it lands in the merge-touched set.
  fs.writeFileSync(
    path.join(parent.path, "doc.rst"),
    "Title\n=======\n\nParent body\n",
    "utf8",
  );
  await commitAll(repo, parent.path, "feat: parent doc edit");

  fs.writeFileSync(path.join(child.path, "other.txt"), "child work\n", "utf8");
  await commitAll(repo, child.path, "feat: child other file");

  const clean = await git(child.path, ["merge", "--no-edit", parent.branch], {
    allowFail: true,
  });
  expect(clean.code).toBe(0);
  expect(await hasConflictMarkers(child.path)).not.toContain("doc.rst");

  return { parent, child };
}

async function markerTaskPart2(
  repo: Repo,
  scope: Awaited<ReturnType<typeof markerTaskPart1>>,
): Promise<void> {
  const { parent, child } = scope;

  // Sanity: real markers in an unmerged file are still reported.
  fs.writeFileSync(path.join(parent.path, "clash.txt"), "base\n", "utf8");
  await commitAll(repo, parent.path, "feat: base clash");
  const bringBase = await git(
    child.path,
    ["merge", "--no-edit", parent.branch],
    {
      allowFail: true,
    },
  );
  expect(bringBase.code).toBe(0);
  fs.writeFileSync(path.join(parent.path, "clash.txt"), "parent v\n", "utf8");
  await commitAll(repo, parent.path, "feat: parent clash");
  fs.writeFileSync(path.join(child.path, "clash.txt"), "child v\n", "utf8");
  await commitAll(repo, child.path, "feat: child clash");
  const clash = await git(child.path, ["merge", "--no-edit", parent.branch], {
    allowFail: true,
  });
  expect(clash.code).not.toBe(0);
  expect(await hasConflictMarkers(child.path)).toContain("clash.txt");
  // ... but the legitimate separator file is never flagged.
  expect(await hasConflictMarkers(child.path)).not.toContain("doc.rst");
}
