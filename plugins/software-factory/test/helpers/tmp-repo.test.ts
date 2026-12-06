import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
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
    try {
      const worktree = repo.createWorktree("tmp-base");
      const gitTmp = repo.git([
        "-c",
        'alias.tmp=!printf %s "$TMPDIR"',
        "tmp",
      ]).stdout;

      expect(tmpBase()).toBe("/tmp");
      expect(path.dirname(repo.dir)).toBe("/tmp");
      expect(path.dirname(worktree)).toBe("/tmp");
      expect(gitTmp).toBe("/tmp");
    } finally {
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
});
