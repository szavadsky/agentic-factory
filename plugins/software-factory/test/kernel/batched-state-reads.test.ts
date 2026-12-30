import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ensureWorktreeSetup } from "../../src/core/checks/setup.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { GitError } from "../../src/core/git/exec.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { syncBranch } from "../../src/kernel/worktree/sync.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

function runtimeFor(integrationBranch: string, root: string) {
  return {
    paths: { repoRoot: root, integrationBranch },
    repo: { identityEnv: () => ({}) },
  } as unknown as Parameters<typeof syncBranch>[0];
}

let repo: TmpRepo;
let spawnLog: string;
const realPath = process.env.PATH;

/** Puts a `git` on PATH that logs each argv line, then runs the real one. */
function countGitSpawns(): void {
  const bin = makeTmp("git-count-bin-");
  spawnLog = path.join(bin, "spawns.log");
  const realGit = Bun.which("git") as string;
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\necho "$*" >> ${shellQuote(spawnLog)}\nexec ${shellQuote(realGit)} "$@"\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${realPath}`;
}

/** Creates a temp dir under /tmp by temporarily pointing TMPDIR there. */
function makeOutsideRepo(): string {
  const oldTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = "/tmp";
  try {
    return makeTmp("plain-");
  } finally {
    if (oldTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmpdir;
  }
}

function revParses(): string[] {
  if (!fs.existsSync(spawnLog)) return [];
  return fs
    .readFileSync(spawnLog, "utf8")
    .split("\n")
    .filter((line) => line.includes(" rev-parse "));
}

beforeEach(() => {
  repo = createTmpRepo();
});

afterEach(() => {
  process.env.PATH = realPath;
  repo.cleanup();
});

describe("syncBranch reads HEAD and MERGE_HEAD in one rev-parse", () => {
  function taskWorktree(): {
    runtime: ReturnType<typeof runtimeFor>;
    wt: string;
  } {
    repo.createBranch("task");
    const wt = repo.createWorktree("task");
    return { runtime: runtimeFor("main", repo.dir), wt };
  }

  it.skipIf(process.platform === "win32")(
    "clean: current, one worktree rev-parse",
    async () => {
      const { runtime, wt } = taskWorktree();
      const head = repo.git(["rev-parse", "main"]).stdout.trim();
      countGitSpawns();
      const sync = await syncBranch(runtime, wt);
      expect(sync).toEqual({ kind: "current", head, commit: head });
      expect(
        revParses().filter((l) => l.includes("HEAD MERGE_HEAD")),
      ).toHaveLength(1);
      expect(revParses().filter((l) => l.includes("--verify"))).toHaveLength(0);
    },
  );

  it("clean with a stray MERGE_HEAD file: still current", async () => {
    const { runtime, wt } = taskWorktree();
    fs.writeFileSync(path.join(wt, "MERGE_HEAD"), "not a merge\n");
    const head = repo.git(["rev-parse", "main"]).stdout.trim();
    const sync = await syncBranch(runtime, wt);
    expect(sync).toEqual({ kind: "current", head, commit: head });
  });

  it.skipIf(process.platform === "win32")(
    "mid-merge: reports the in-flight MERGE_HEAD as conflict",
    async () => {
      repo.writeFile("f.txt", "base\n");
      repo.commit("base");
      repo.createBranch("task");
      const wt = repo.createWorktree("task");
      repo.writeFile("f.txt", "main\n");
      const mainHead = repo.commit("main change");
      fs.writeFileSync(path.join(wt, "f.txt"), "task\n");
      repo.git(["add", "f.txt"], { cwd: wt });
      repo.git(["commit", "-m", "task change"], { cwd: wt });
      repo.git(["merge", "main"], { cwd: wt, allowFail: true });
      countGitSpawns();
      const sync = await syncBranch(runtimeFor("main", repo.dir), wt);
      expect(sync).toEqual({
        kind: "conflict",
        head: mainHead,
        paths: ["f.txt"],
      });
      expect(
        revParses().filter((l) => l.includes("HEAD MERGE_HEAD")),
      ).toHaveLength(1);
    },
  );

  it("unborn HEAD still throws", async () => {
    const empty = makeTmp("unborn-");
    repo.git(["init", "-q", empty]);
    await expect(
      syncBranch(runtimeFor("main", repo.dir), empty),
    ).rejects.toThrow(GitError);
  });

  it("unborn HEAD with a stray MERGE_HEAD file still throws", async () => {
    const empty = makeTmp("unborn-");
    repo.git(["init", "-q", empty]);
    fs.writeFileSync(path.join(empty, "MERGE_HEAD"), "not a merge\n");
    await expect(
      syncBranch(runtimeFor("main", repo.dir), empty),
    ).rejects.toThrow(GitError);
  });
});

describe("ensureWorktreeSetup probes git-dir and HEAD^{tree} in one rev-parse", () => {
  it.skipIf(process.platform === "win32")(
    "clean, no lockfile: marker keyed on the tree, one rev-parse",
    async () => {
      countGitSpawns();
      expect(
        await ensureWorktreeSetup({ commands: ["true"], cwd: repo.dir }),
      ).toBeDefined();
      expect(revParses()).toHaveLength(1);
      const gitDir = path.resolve(
        repo.dir,
        repo.git(["rev-parse", "--git-dir"]).stdout.trim(),
      );
      expect(fs.existsSync(path.join(gitDir, "factory-setup"))).toBe(true);
      expect(
        await ensureWorktreeSetup({ commands: ["true"], cwd: repo.dir }),
      ).toBeUndefined();
    },
  );

  it("mid-merge: same marker and skip as clean", async () => {
    repo.writeFile("f.txt", "base\n");
    repo.commit("base");
    repo.createBranch("other");
    repo.writeFile("f.txt", "main\n");
    repo.commit("main change");
    repo.git(["checkout", "other"]);
    repo.writeFile("f.txt", "other\n");
    repo.commit("other change");
    repo.git(["merge", "main"], { allowFail: true });
    expect(fs.existsSync(path.join(repo.dir, ".git", "MERGE_HEAD"))).toBe(true);
    expect(
      await ensureWorktreeSetup({ commands: ["true"], cwd: repo.dir }),
    ).toBeDefined();
    expect(
      await ensureWorktreeSetup({ commands: ["true"], cwd: repo.dir }),
    ).toBeUndefined();
  });

  it("unborn HEAD: no tree, so no marker and setup reruns", async () => {
    const empty = makeTmp("unborn-");
    repo.git(["init", "-q", empty]);
    expect(
      await ensureWorktreeSetup({ commands: ["true"], cwd: empty }),
    ).toBeDefined();
    expect(
      await ensureWorktreeSetup({ commands: ["true"], cwd: empty }),
    ).toBeDefined();
    expect(fs.existsSync(path.join(empty, ".git", "factory-setup"))).toBe(
      false,
    );
  });

  it("outside a repo: no marker, setup runs", async () => {
    // makeOutsideRepo points TMPDIR at /tmp while creating the directory, so it lands outside the repo.
    const plain = makeOutsideRepo();
    try {
      expect(
        await ensureWorktreeSetup({ commands: ["true"], cwd: plain }),
      ).toBeDefined();
    } finally {
      removeTreeSync(plain);
    }
  });
});
