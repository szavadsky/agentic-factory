import { afterEach, beforeEach, expect, it } from "bun:test";
import path from "node:path";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import { commitAll } from "../../src/core/git/commit.js";
import { git } from "../../src/core/git/exec.js";
import { Repo } from "../../src/core/git/repo.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

let tmpRepo: TmpRepo;
let wtRoot: string;
let repo: Repo;

beforeEach(() => {
  tmpRepo = createTmpRepo();
  wtRoot = makeTmp("factory-wt-paths-");
  repo = new Repo({
    mainRoot: tmpRepo.dir,
    worktreeRoot: wtRoot,
    identity: { name: "Commit Tester", email: "tester@factory.local" },
  });
});

afterEach(() => {
  tmpRepo.cleanup();
  removeTreeSync(wtRoot);
});

it("commits explicit paths that name an ignored or absent path", async () => {
  tmpRepo.writeFile(".gitignore", "scratch/\n");
  tmpRepo.writeFile("keep.txt", "v1\n");
  tmpRepo.writeFile("gone.txt", "x\n");
  tmpRepo.commit("seed", [".gitignore", "keep.txt", "gone.txt"]);
  tmpRepo.writeFile("scratch/out.txt", "ignored\n");
  tmpRepo.writeFile("keep.txt", "v2\n");
  removeFileSync(path.join(tmpRepo.dir, "gone.txt"));

  const sha = await commitAll(repo, tmpRepo.dir, "paths", {
    paths: ["scratch/out.txt", "never-existed.txt", "keep.txt", "gone.txt"],
  });
  expect(sha).toBeString();
  const changed = (
    await git(tmpRepo.dir, ["show", "--name-status", "--format=", "HEAD"])
  ).stdout
    .trim()
    .split("\n")
    .sort();
  expect(changed).toEqual(["D\tgone.txt", "M\tkeep.txt"]);
});

it("commits nothing, without error, when every explicit path is ignored or absent", async () => {
  tmpRepo.writeFile(".gitignore", "scratch/\n");
  tmpRepo.commit("seed", [".gitignore"]);
  tmpRepo.writeFile("scratch/out.txt", "ignored\n");

  expect(
    await commitAll(repo, tmpRepo.dir, "none", {
      paths: ["scratch/out.txt", "never-existed.txt"],
    }),
  ).toBeNull();
});

it("skips an ignored directory that holds a tracked file", async () => {
  tmpRepo.writeFile(".gitignore", "scratch/\n");
  tmpRepo.writeFile("keep.txt", "v1\n");
  tmpRepo.writeFile("scratch/tracked.txt", "t1\n");
  tmpRepo.commit("seed", [".gitignore", "keep.txt"]);
  await git(tmpRepo.dir, ["add", "-f", "scratch/tracked.txt"]);
  await git(tmpRepo.dir, ["commit", "-m", "force-track"]);
  tmpRepo.writeFile("scratch/tracked.txt", "t2\n");
  tmpRepo.writeFile("keep.txt", "v2\n");

  const sha = await commitAll(repo, tmpRepo.dir, "dir", {
    paths: ["scratch", "keep.txt"],
  });
  expect(sha).toBeString();
  const changed = (
    await git(tmpRepo.dir, ["show", "--name-status", "--format=", "HEAD"])
  ).stdout.trim();
  expect(changed).toBe("M\tkeep.txt");
});

for (const change of ["modified", "deleted"] as const) {
  it(`stages a ${change} tracked file named under an ignored directory`, async () => {
    tmpRepo.writeFile(".gitignore", "scratch/\n");
    tmpRepo.writeFile("scratch/tracked.txt", "t1\n");
    tmpRepo.commit("seed", [".gitignore"]);
    await git(tmpRepo.dir, ["add", "-f", "scratch/tracked.txt"]);
    await git(tmpRepo.dir, ["commit", "-m", "force-track"]);
    tmpRepo.writeFile("scratch/untracked.txt", "u\n");
    if (change === "modified") tmpRepo.writeFile("scratch/tracked.txt", "t2\n");
    else removeFileSync(path.join(tmpRepo.dir, "scratch/tracked.txt"));

    const sha = await commitAll(repo, tmpRepo.dir, "file", {
      paths: ["scratch/tracked.txt", "scratch/untracked.txt"],
    });
    expect(sha).toBeString();
    const changed = (
      await git(tmpRepo.dir, ["show", "--name-status", "--format=", "HEAD"])
    ).stdout.trim();
    expect(changed).toBe(
      `${change === "modified" ? "M" : "D"}\tscratch/tracked.txt`,
    );
  });
}
