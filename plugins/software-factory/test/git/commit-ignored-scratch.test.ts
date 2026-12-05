import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import { git } from "../../src/core/git/exec.js";
import { Repo } from "../../src/core/git/repo.js";
import { gateScratchDirs } from "../../src/kernel/gate-command.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

describe("commitAll with ignored gate scratch", () => {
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

  it("commits when the scratch dir is git-ignored", async () => {
    // Gate scratch under a git-ignored parent (`.cache` in .gitignore)
    // still commits: the ignored dir needs no explicit `:(exclude)`, and
    // an explicit exclude on it would fail the add. Regression for the
    // bugreport2 i2/i4 staging bug where every commit after a checks run
    // parked `failed`.
    tmpRepo.writeFile(".gitignore", ".cache\n");
    await git(tmpRepo.dir, ["add", "-A", "--", ".gitignore"]);
    await git(tmpRepo.dir, ["commit", "-m", "ignore cache"]);
    const wt = tmpRepo.createWorktree("ignored-scratch");
    const scratch = path.join(wt, ".cache", "gate");
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, "out.txt"), "gate output\n", "utf8");
    fs.writeFileSync(path.join(wt, "work.txt"), "real work\n", "utf8");

    // Precondition: the scratch dir is ignored.
    const ignored = await git(
      wt,
      ["check-ignore", "-q", path.join(".cache", "gate", "out.txt")],
      { allowFail: true },
    );
    expect(ignored.code).toBe(0);

    const sha = await commitAll(repo, wt, "factory: work", {
      exclude: gateScratchDirs([{ env: { TMPDIR: ".cache/gate" } }]),
    });
    expect(sha).toBeString();
    if (sha === null) throw new Error("commitAll returned null");
    const committed = (
      await git(wt, ["show", "--name-only", "--format=", sha])
    ).stdout;
    expect(committed).toContain("work.txt");
    expect(committed).not.toContain(".cache");
  });
});
