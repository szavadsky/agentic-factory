import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { git } from "../../src/core/git/exec.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { makeTmp } from "../helpers/tmp.js";

describe("GIT_OPTIONAL_LOCKS=0", () => {
  it("allows concurrent status and reset --hard without lock error", async () => {
    const repo = createTmpRepo();

    const stop = Date.now() + 2000;

    const statusLoop = async () => {
      while (Date.now() < stop) {
        await git(repo.dir, ["status"]);
      }
    };

    const resetLoop = async () => {
      while (Date.now() < stop) {
        await git(repo.dir, ["reset", "--hard", "HEAD"]);
      }
    };

    // Run them concurrently
    await Promise.all([statusLoop(), resetLoop()]);
  });
});

describe("worktree list beside a worktree add", () => {
  // A dangling `locked` link is what git sees when the marker vanishes between
  // its existence check and its read.
  it.skipIf(process.platform === "win32")(
    "lists again when the lock marker vanishes under git",
    async () => {
      const repo = createTmpRepo();
      const tree = path.join(makeTmp("list-race-"), "tree");
      await git(repo.dir, ["worktree", "add", "--detach", tree]);
      const marker = path.join(repo.dir, ".git/worktrees/tree/locked");
      const target = `${marker}.target`;
      fs.symlinkSync(target, marker);
      const appears = setTimeout(() => fs.writeFileSync(target, ""), 30);
      try {
        const listed = await git(repo.dir, ["worktree", "list", "--porcelain"]);
        expect(listed.stdout).toContain("tree");
      } finally {
        clearTimeout(appears);
      }
    },
  );
});
