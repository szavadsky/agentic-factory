import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import { commitAll } from "../../src/core/git/commit.js";
import { Repo } from "../../src/core/git/repo.js";
import { installGitCounter } from "../helpers/git-counter.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

/** Real `git diff --cached` execs recorded in the shim log. */
function cachedDiffSpawns(logPath: string): number {
  return fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.includes("diff --cached")).length;
}

describe("commitAll staged-diff spawns", () => {
  let tmpRepo: TmpRepo;
  let repo: Repo;

  beforeEach(() => {
    tmpRepo = createTmpRepo();
    repo = new Repo({
      mainRoot: tmpRepo.dir,
      worktreeRoot: tmpRepo.dir,
      identity: { name: "Commit Tester", email: "tester@factory.local" },
    });
  });

  afterEach(() => {
    tmpRepo.cleanup();
  });

  it("reads the staged diff in one exec for a dirty index", async () => {
    tmpRepo.writeFile("counted.txt", "work\n");
    const counter = installGitCounter();
    try {
      fs.writeFileSync(counter.logPath, "");
      const sha = await commitAll(repo, tmpRepo.dir, "factory: counted");
      expect(sha).toBeString();
      expect(cachedDiffSpawns(counter.logPath)).toBe(1);
    } finally {
      counter.restore();
    }
  });

  it("reads the staged diff in one exec for a clean index", async () => {
    const counter = installGitCounter();
    try {
      fs.writeFileSync(counter.logPath, "");
      expect(await commitAll(repo, tmpRepo.dir, "factory: clean")).toBeNull();
      expect(cachedDiffSpawns(counter.logPath)).toBe(1);
    } finally {
      counter.restore();
    }
  });
});
