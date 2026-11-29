import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import { Repo } from "../../src/core/git/repo.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

/**
 * Interposes a `git` shim on PATH that logs every real invocation, so a test
 * can count execs instead of trusting the source's call shape.
 */
function installGitCounter(): { logPath: string; restore: () => void } {
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-git-shim-"));
  const logPath = path.join(shimDir, "spawns.log");
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  fs.writeFileSync(
    path.join(shimDir, "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${logPath}'\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );

  const originalPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${originalPath ?? ""}`;
  return {
    logPath,
    restore: () => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      fs.rmSync(shimDir, { recursive: true, force: true });
    },
  };
}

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
