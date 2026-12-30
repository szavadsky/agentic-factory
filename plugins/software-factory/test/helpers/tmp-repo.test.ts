import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { hostOs } from "../../src/core/os/index.js";
import { SCRATCH_OWNER_FILE } from "../../src/core/scratch-owner.js";
import { makeTmp, tmpBase } from "./tmp.js";
import { createTmpRepo } from "./tmp-repo.js";

describe("createTmpRepo", () => {
  test("routes the repo, its worktrees and git's TMPDIR through tmpBase", () => {
    const owner = makeTmp("tmp-repo-factory-tmp-");
    const factoryTmp = path.join(owner, ".factory-runtime");
    fs.mkdirSync(factoryTmp);
    const priorTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = factoryTmp;
    const repo = createTmpRepo();
    const marker = `git-tmp-probe-${process.pid}`;
    try {
      const worktree = repo.createWorktree("tmp-base");
      // The child shell names TMPDIR in its own path form; a write proves the
      // directory git was handed is the native temp base.
      repo.git(["-c", `alias.tmp=!printf x > "$TMPDIR/${marker}"`, "tmp"]);

      expect(tmpBase()).toBe(hostOs().nativeTempRoot());
      expect(path.dirname(repo.dir)).toBe(hostOs().nativeTempRoot());
      expect(path.dirname(worktree)).toBe(hostOs().nativeTempRoot());
      expect(fs.existsSync(path.join(tmpBase(), marker))).toBe(true);
    } finally {
      removeFileSync(path.join(tmpBase(), marker));
      repo.cleanup();
      if (priorTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = priorTmpdir;
    }
  });

  test("disables git background maintenance so template copies cannot race lock files", () => {
    const repo = createTmpRepo();
    try {
      expect(repo.git(["config", "maintenance.auto"]).stdout).toBe("false");
      expect(repo.git(["config", "gc.auto"]).stdout).toBe("0");
    } finally {
      repo.cleanup();
    }
  });

  test("default createWorktree succeeds directly under tmpBase with a clean status and no scratch owner file", () => {
    const repo = createTmpRepo();
    try {
      const worktree = repo.createWorktree("default-wt");
      expect(fs.existsSync(worktree)).toBe(true);
      expect(path.dirname(worktree)).toBe(tmpBase());
      expect(fs.existsSync(path.join(worktree, SCRATCH_OWNER_FILE))).toBe(
        false,
      );
      expect(
        repo.git(["status", "--porcelain"], { cwd: worktree }).stdout,
      ).toBe("");
    } finally {
      repo.cleanup();
    }
  });

  test("cleanup keeps the worktree parent that other test processes share", () => {
    const repo = createTmpRepo();
    const parent = path.join(tmpBase(), ".factory-worktrees");
    const own = path.join(parent, path.basename(repo.dir));
    fs.mkdirSync(own, { recursive: true });
    repo.cleanup();
    expect(fs.existsSync(own)).toBe(false);
    expect(fs.existsSync(parent)).toBe(true);
  });
});
