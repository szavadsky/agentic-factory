import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { git } from "../../src/core/git/exec.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { makeTmp } from "../helpers/tmp.js";
import { waitForCondition } from "../helpers/process.js";
import { realGitPath } from "../helpers/real-git.js";
import { removeFileSync } from "../../src/core/fs-retry.js";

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

  it.skipIf(process.platform === "win32")(
    "lists again when an admin entry is half-written under git",
    async () => {
      const repo = createTmpRepo();
      const tree = path.join(makeTmp("list-race-"), "tree");
      await git(repo.dir, ["worktree", "add", "--detach", tree]);
      const entry = path.join(repo.dir, ".git/worktrees/tree/commondir");
      const saved = fs.readFileSync(entry, "utf8");
      const target = `${entry}.target`;
      removeFileSync(entry);
      fs.symlinkSync(target, entry);
      const appears = setTimeout(() => fs.writeFileSync(target, saved), 30);
      try {
        const listed = await git(repo.dir, ["worktree", "list", "--porcelain"]);
        expect(listed.stdout).toContain("tree");
      } finally {
        clearTimeout(appears);
      }
    },
  );
});

async function appearsWithin(
  target: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (fs.existsSync(target)) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return fs.existsSync(target);
}

describe("worktree admin commands", () => {
  it.skipIf(process.platform === "win32")(
    "does not run an in-process prune beside an in-flight worktree add",
    async () => {
      const repo = createTmpRepo();
      await git(repo.dir, ["rev-parse", "HEAD"]);

      const shimDir = makeTmp("git-shim-");
      const shimPath = path.join(shimDir, "git");
      const started = path.join(shimDir, "started");
      const release = path.join(shimDir, "release");
      const pruned = path.join(shimDir, "pruned");
      const realGit = realGitPath();
      fs.writeFileSync(
        shimPath,
        `#!/bin/sh
prev=""
sub=""
for arg in "$@"; do
  if [ "$prev" = "worktree" ]; then
    sub="$arg"
  fi
  prev="$arg"
done
if [ "$sub" = "add" ]; then
  touch "${started}"
  i=0
  while [ ! -f "${release}" ] && [ "$i" -lt 500 ]; do
    sleep 0.01
    i=$((i + 1))
  done
fi
if [ "$sub" = "prune" ]; then
  touch "${pruned}"
fi
exec "${realGit}" "$@"
`,
      );
      fs.chmodSync(shimPath, 0o755);

      const originalPath = process.env.PATH;
      process.env.PATH = `${shimDir}${path.delimiter}${originalPath ?? ""}`;
      let addPromise: ReturnType<typeof git> | undefined;
      let prunePromise: ReturnType<typeof git> | undefined;
      try {
        const tree = path.join(makeTmp("prune-race-"), "tree");
        addPromise = git(repo.dir, ["worktree", "add", "--detach", tree]);
        await waitForCondition(
          () => fs.existsSync(started),
          "worktree add shim to start",
        );
        prunePromise = git(repo.dir, ["worktree", "prune"]);
        expect(await appearsWithin(pruned, 500)).toBe(false);
        fs.writeFileSync(release, "");
        await Promise.all([addPromise, prunePromise]);
        expect(fs.existsSync(path.join(tree, ".git"))).toBe(true);
      } finally {
        fs.writeFileSync(release, "");
        await Promise.allSettled([addPromise, prunePromise]);
        if (originalPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = originalPath;
        }
      }
    },
  );
});
