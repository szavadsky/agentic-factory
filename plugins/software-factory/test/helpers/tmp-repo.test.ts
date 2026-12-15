import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { makeTmp, tmpBase } from "./tmp.js";
import { createTmpRepo } from "./tmp-repo.js";

describe("createTmpRepo", () => {
  test.skipIf(process.platform === "win32")(
    "routes the repo, its worktrees and git's TMPDIR through tmpBase",
    () => {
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
        fs.rmSync(path.join(tmpBase(), marker), { force: true });
        repo.cleanup();
        if (priorTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = priorTmpdir;
      }
    },
  );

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
