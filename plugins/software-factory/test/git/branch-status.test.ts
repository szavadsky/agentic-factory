import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "../../src/core/git/exec.js";
import { branchStatus, porcelainStatus } from "../../src/core/git/status.js";
import { worktreeState } from "../../src/kernel/worktree/containment-state.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function repo(commit = true): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "branch-status-"));
  dirs.push(dir);
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "t@example.com"]);
  await git(dir, ["config", "user.name", "t"]);
  if (commit) {
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    await git(dir, ["add", "-A"]);
    await git(dir, ["commit", "-m", "init"]);
  }
  return dir;
}

/** The three reads `worktreeState` made before the batch. */
async function oldReads(dir: string) {
  const branch = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFail: true,
  });
  const head = await git(dir, ["rev-parse", "HEAD"], { allowFail: true });
  const entries = await porcelainStatus(dir, { untracked: "normal" });
  return {
    branch: branch.stdout.trim(),
    head: head.stdout.trim(),
    entries,
  };
}

describe("worktreeState from one porcelain v2 read", () => {
  it("matches the old reads on a clean branch", async () => {
    const dir = await repo();
    expect(await worktreeState(dir)).toEqual(await oldReads(dir));
  });

  it("maps a detached head to HEAD", async () => {
    const dir = await repo();
    await git(dir, ["checkout", "--detach"]);
    const state = await worktreeState(dir);
    expect(state.branch).toBe("HEAD");
    expect(state).toEqual(await oldReads(dir));
  });

  it("maps an unborn head to the old strings", async () => {
    const dir = await repo(false);
    fs.writeFileSync(path.join(dir, "new.txt"), "n\n");
    const state = await worktreeState(dir);
    expect(state).toEqual(await oldReads(dir));
    expect(state.entries).toEqual([{ code: "??", path: "new.txt" }]);
  });

  it("keeps both paths of a rename and the staged/unstaged codes", async () => {
    const dir = await repo();
    await git(dir, ["mv", "a.txt", "b c.txt"]);
    fs.writeFileSync(path.join(dir, "b c.txt"), "changed\n");
    fs.writeFileSync(path.join(dir, "tracked.txt"), "t\n");
    await git(dir, ["add", "tracked.txt"]);
    fs.appendFileSync(path.join(dir, "tracked.txt"), "more\n");
    const state = await worktreeState(dir);
    expect(state).toEqual(await oldReads(dir));
    expect(state.entries).toContainEqual({
      code: "RM",
      path: "b c.txt",
      from: "a.txt",
    });
    expect(state.entries).toContainEqual({ code: "AM", path: "tracked.txt" });
  });

  it("collapses untracked directories (normal), not every file", async () => {
    const dir = await repo();
    fs.mkdirSync(path.join(dir, "d"));
    fs.writeFileSync(path.join(dir, "d", "x.txt"), "x\n");
    fs.writeFileSync(path.join(dir, "d", "y.txt"), "y\n");
    const state = await worktreeState(dir);
    expect(state.entries).toEqual([{ code: "??", path: "d/" }]);
    expect(state).toEqual(await oldReads(dir));
  });

  it("matches the old code for an unmerged path", async () => {
    const dir = await repo();
    await git(dir, ["branch", "other"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "main\n");
    await git(dir, ["commit", "-am", "main"]);
    await git(dir, ["checkout", "other"]);
    fs.writeFileSync(path.join(dir, "a.txt"), "other\n");
    await git(dir, ["commit", "-am", "other"]);
    await git(dir, ["merge", "main"], { allowFail: true });
    const state = await worktreeState(dir);
    expect(state.entries).toEqual([{ code: "UU", path: "a.txt" }]);
    expect(state).toEqual(await oldReads(dir));
  });

  it("is undefined outside a repository", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "branch-status-none-"));
    dirs.push(dir);
    // The gate's TMPDIR can sit inside a repository; stop discovery at the parent.
    const env = { GIT_CEILING_DIRECTORIES: path.dirname(dir) };
    expect(await branchStatus(dir, { env })).toBeUndefined();
  });
});

describe("spawn count", () => {
  it.skipIf(process.platform === "win32")(
    "reads branch, head and status in one git spawn",
    async () => {
      const dir = await repo();
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "git-count-"));
      dirs.push(bin);
      const log = path.join(bin, "log");
      const real = Bun.which("git");
      fs.writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh\necho x >> "${log}"\nexec "${real}" "$@"\n`,
        { mode: 0o755 },
      );
      const savedPath = process.env.PATH;
      process.env.PATH = `${bin}:${savedPath}`;
      try {
        // Prime the per-directory identity probe so it is not counted.
        await git(dir, ["rev-parse", "HEAD"]);
        fs.writeFileSync(log, "");
        await worktreeState(dir);
        const after = fs.readFileSync(log, "utf8").split("\n").length - 1;
        fs.writeFileSync(log, "");
        await oldReads(dir);
        const before = fs.readFileSync(log, "utf8").split("\n").length - 1;
        expect({ before, after }).toEqual({ before: 3, after: 1 });
      } finally {
        process.env.PATH = savedPath;
      }
    },
  );
});
