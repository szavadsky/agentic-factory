import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { git } from "../../src/core/git/exec.js";
import { hostOs } from "../../src/core/os/index.js";
import { waitDead, waitForCondition } from "../helpers/process.js";
import { realGitPath } from "../helpers/real-git.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";

const EXEC_SOURCE = path.join(
  import.meta.dir,
  "..",
  "..",
  "src",
  "core",
  "git",
  "exec.ts",
);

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

interface WorktreeShim {
  dir: string;
  started: string;
  release: string;
  shimPid: string;
  marker(subcommand: string): string;
}

/** A git shim that holds `worktree add` until released and marks other admin commands. */
function installWorktreeShim(): WorktreeShim {
  const dir = makeTmp("git-shim-");
  const shimPath = path.join(dir, "git");
  const started = path.join(dir, "started");
  const release = path.join(dir, "release");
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
  echo $$ > "${dir}/shim.pid"
  touch "${started}"
  i=0
  while [ ! -f "${release}" ] && [ "$i" -lt 500 ]; do
    sleep 0.01
    i=$((i + 1))
  done
fi
if [ -n "$sub" ] && [ "$sub" != "add" ]; then
  touch "${dir}/$sub"
fi
exec "${realGit}" "$@"
`,
  );
  fs.chmodSync(shimPath, 0o755);
  return {
    dir,
    started,
    release,
    shimPid: path.join(dir, "shim.pid"),
    marker: (subcommand: string) => path.join(dir, subcommand),
  };
}

async function withGitShim<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${originalPath ?? ""}`;
  try {
    return await fn();
  } finally {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
  }
}

/** Writes a child-process script that runs one `worktree add` through the engine. */
function writeChildAddScript(dir: string, cwd: string, tree: string): string {
  const script = path.join(dir, "child.ts");
  fs.writeFileSync(
    script,
    `import { git } from ${JSON.stringify(pathToFileURL(EXEC_SOURCE).href)};
const res = await git(${JSON.stringify(cwd)}, ["worktree", "add", "--detach", ${JSON.stringify(tree)}]);
process.exit(res.code);
`,
  );
  return script;
}

describe("worktree admin commands", () => {
  it.skipIf(process.platform === "win32")(
    "does not run an in-process prune beside an in-flight worktree add",
    async () => {
      const repo = createTmpRepo();
      await git(repo.dir, ["rev-parse", "HEAD"]);
      const shim = installWorktreeShim();
      let addPromise: ReturnType<typeof git> | undefined;
      let prunePromise: ReturnType<typeof git> | undefined;
      try {
        await withGitShim(shim.dir, async () => {
          const tree = path.join(makeTmp("prune-race-"), "tree");
          addPromise = git(repo.dir, ["worktree", "add", "--detach", tree]);
          await waitForCondition(
            () => fs.existsSync(shim.started),
            "worktree add shim to start",
          );
          prunePromise = git(repo.dir, ["worktree", "prune"]);
          expect(await appearsWithin(shim.marker("prune"), 500)).toBe(false);
          fs.writeFileSync(shim.release, "");
          await Promise.all([addPromise, prunePromise]);
          expect(fs.existsSync(path.join(tree, ".git"))).toBe(true);
        });
      } finally {
        fs.writeFileSync(shim.release, "");
        await Promise.allSettled([addPromise, prunePromise]);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "serializes worktree admin commands from a linked worktree and subdir",
    async () => {
      const repo = createTmpRepo();
      const linked = repo.createWorktree("linked");
      const subdir = path.join(repo.dir, "sub");
      fs.mkdirSync(subdir);
      const shim = installWorktreeShim();
      let addPromise: ReturnType<typeof git> | undefined;
      let prunePromise: ReturnType<typeof git> | undefined;
      try {
        await withGitShim(shim.dir, async () => {
          const tree = path.join(makeTmp("cwd-race-"), "tree");
          addPromise = git(linked, ["worktree", "add", "--detach", tree]);
          await waitForCondition(
            () => fs.existsSync(shim.started),
            "linked-worktree add shim to start",
          );
          prunePromise = git(subdir, ["worktree", "prune"]);
          expect(await appearsWithin(shim.marker("prune"), 500)).toBe(false);
          fs.writeFileSync(shim.release, "");
          await Promise.all([addPromise, prunePromise]);
          expect(fs.existsSync(path.join(tree, ".git"))).toBe(true);
        });
      } finally {
        fs.writeFileSync(shim.release, "");
        await Promise.allSettled([addPromise, prunePromise]);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "serializes worktree admin commands across processes sharing a repo",
    async () => {
      const repo = createTmpRepo();
      const linked = repo.createWorktree("linked");
      const subdir = path.join(repo.dir, "sub");
      fs.mkdirSync(subdir);
      const shim = installWorktreeShim();
      const tree = path.join(makeTmp("process-race-"), "tree");
      let child: ReturnType<typeof spawn> | undefined;
      let childExited: Promise<number | null> | undefined;
      let listPromise: ReturnType<typeof git> | undefined;
      let prunePromise: ReturnType<typeof git> | undefined;
      try {
        await withGitShim(shim.dir, async () => {
          const script = writeChildAddScript(shim.dir, subdir, tree);
          const spawned = spawn(process.execPath, [script], {
            cwd: repo.dir,
            stdio: ["ignore", "ignore", "pipe"],
          });
          child = spawned;
          let childStderr = "";
          spawned.stderr?.on("data", (chunk: Buffer) => {
            childStderr += chunk.toString();
          });
          childExited = new Promise((resolve) => {
            spawned.on("close", (code) => resolve(code));
          });
          await waitForCondition(
            () => fs.existsSync(shim.started),
            "child worktree add shim to start",
          );
          listPromise = git(linked, ["worktree", "list", "--porcelain"]);
          prunePromise = git(repo.dir, ["worktree", "prune"]);
          expect(await appearsWithin(shim.marker("list"), 500)).toBe(false);
          expect(await appearsWithin(shim.marker("prune"), 500)).toBe(false);
          fs.writeFileSync(shim.release, "");
          const [listed, , childCode] = await Promise.all([
            listPromise,
            prunePromise,
            childExited,
          ]);
          expect(childCode, childStderr).toBe(0);
          expect(listed.stdout).toContain("tree");
          expect(fs.existsSync(path.join(tree, ".git"))).toBe(true);
        });
      } finally {
        fs.writeFileSync(shim.release, "");
        child?.kill("SIGKILL");
        await Promise.allSettled([childExited, listPromise, prunePromise]);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "takes over a dead process's worktree admin lock",
    async () => {
      const repo = createTmpRepo();
      const shim = installWorktreeShim();
      const tree = path.join(makeTmp("stale-lock-"), "tree");
      let child: ReturnType<typeof spawn> | undefined;
      let childExited: Promise<number | null> | undefined;
      let shimPid: number | undefined;
      try {
        await withGitShim(shim.dir, async () => {
          const script = writeChildAddScript(shim.dir, repo.dir, tree);
          const spawned = spawn(process.execPath, [script], {
            cwd: repo.dir,
            stdio: "ignore",
          });
          child = spawned;
          childExited = new Promise((resolve) => {
            spawned.on("close", (code) => resolve(code));
          });
          await waitForCondition(
            () => fs.existsSync(shim.started),
            "child worktree add shim to start",
          );
          shimPid = Number(fs.readFileSync(shim.shimPid, "utf8").trim());
          spawned.kill("SIGKILL");
          await childExited;
          hostOs().killGroup(shimPid, "SIGKILL");
          await waitDead([shimPid]);
          fs.writeFileSync(shim.release, "");
          await git(repo.dir, ["worktree", "prune"]);
          expect(fs.existsSync(path.join(tree, ".git"))).toBe(false);
        });
      } finally {
        fs.writeFileSync(shim.release, "");
        child?.kill("SIGKILL");
        if (shimPid !== undefined) hostOs().killGroup(shimPid, "SIGKILL");
        await Promise.allSettled([childExited]);
      }
    },
  );
});
