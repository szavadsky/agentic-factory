import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeAtFileEnd } from "../setup/tmp-cleanup.js";
import { makeTmp, makeTmpPath, removeTree, tmpBase } from "./tmp.js";
import { SCRATCH_OWNER_FILE } from "../../src/core/scratch-owner.js";

export interface TmpRepo {
  dir: string;
  worktrees: string[];
  writeFile(relPath: string, content: string): void;
  readFile(relPath: string): string;
  commit(message: string, paths?: string[]): string;
  createBranch(branchName: string, startPoint?: string): void;
  createWorktree(branchName: string, wtPath?: string): string;
  git(
    args: string[],
    opts?: { allowFail?: boolean; env?: Record<string, string>; cwd?: string },
  ): {
    stdout: string;
    stderr: string;
    code: number;
  };
  cleanup(): void;
}

const DEFAULT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Factory Test",
  GIT_AUTHOR_EMAIL: "test@factory.local",
  GIT_COMMITTER_NAME: "Factory Test",
  GIT_COMMITTER_EMAIL: "test@factory.local",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  LC_ALL: "C",
};

/** A repo's `git` runner, as the cleanup helpers call it. */
type GitRunner = TmpRepo["git"];

function removeWorktrees(
  worktrees: readonly string[],
  runGit: GitRunner,
): void {
  for (const wt of worktrees) {
    try {
      runGit(["worktree", "remove", "--force", wt], { allowFail: true });
    } catch {}
    try {
      fs.rmSync(wt, { recursive: true, force: true });
    } catch {}
  }
  try {
    runGit(["worktree", "prune"], { allowFail: true });
  } catch {}
}

/** Sibling worktree roots and dirs created alongside `dir` (e.g. dir-wt). */
function removeSiblingDirs(dir: string): void {
  try {
    const parentDir = path.dirname(dir);
    const baseName = path.basename(dir);
    if (!fs.existsSync(parentDir)) return;
    for (const entry of fs.readdirSync(parentDir)) {
      if (!entry.includes(baseName) || entry === baseName) continue;
      try {
        fs.rmSync(path.join(parentDir, entry), {
          recursive: true,
          force: true,
        });
      } catch {}
    }
  } catch {}
}

/**
 * The kernel's `.factory-worktrees/<name>` checkout root beside `dir`, then
 * the `.factory-worktrees` parent. Tests sharing the tmp base may still use
 * the parent, so it goes only when empty.
 */
function removeFactoryWorktrees(dir: string): void {
  const parent = path.resolve(dir, "..", ".factory-worktrees");
  removeTree(path.join(parent, path.basename(dir)));
  try {
    fs.rmdirSync(parent);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "ENOENT") throw error;
  }
}

/**
 * Stray preflight-probe / preflight-overlay dirs left by crashed runs, but only
 * ones older than an hour. A live baseline worktree (or a concurrent launch)
 * uses the same prefix and must never be swept; process birth is the wrong
 * comparison because the parent factory predates us.
 */
function sweepStaleProbeDirs(): void {
  try {
    const tmp = os.tmpdir();
    const cutoff = Date.now() - 3_600_000;
    if (!fs.existsSync(tmp)) return;
    for (const entry of fs.readdirSync(tmp)) {
      if (
        !entry.startsWith("preflight-probe-") &&
        !entry.startsWith("preflight-overlay-")
      ) {
        continue;
      }
      try {
        const st = fs.statSync(path.join(tmp, entry));
        if (st.mtimeMs < cutoff) {
          fs.rmSync(path.join(tmp, entry), { recursive: true, force: true });
        }
      } catch {}
    }
  } catch {}
}

/** A repo's git runner, with the test env and TMPDIR normalization applied. */
function makeGitRunner(dir: string): TmpRepo["git"] {
  return function runGit(
    args: string | string[],
    opts: {
      cwd?: string;
      allowFail?: boolean;
      env?: Record<string, string>;
    } = {},
  ): { stdout: string; stderr: string; code: number } {
    const cwd = opts.cwd ?? dir;
    const baseTmp = tmpBase();
    const env = {
      ...process.env,
      TMPDIR: baseTmp,
      TMP: baseTmp,
      TEMP: baseTmp,
      ...DEFAULT_ENV,
      ...(opts.env ?? {}),
    };
    const argsArr = Array.isArray(args) ? args : [args];
    try {
      const stdout = execFileSync("git", argsArr, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        windowsHide: true,
      });
      return { stdout: stdout.trimEnd(), stderr: "", code: 0 };
    } catch (err: any) {
      if (!opts.allowFail) {
        throw new Error(
          `git ${argsArr.join(" ")} failed in ${cwd}: ${err.stderr || err.message}`,
        );
      }
      return {
        stdout: (err.stdout ?? "").toString().trimEnd(),
        stderr: (err.stderr ?? "").toString().trimEnd(),
        code: err.status ?? 1,
      };
    }
  };
}

/** The repo operations that close over its dir, worktrees and git runner. */
function makeRepoOps(
  dir: string,
  worktrees: string[],
  runGit: TmpRepo["git"],
): Omit<TmpRepo, "dir" | "git" | "cleanup"> {
  return {
    worktrees,
    writeFile(relPath: string, content: string): void {
      const fullPath = path.resolve(dir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, "utf8");
    },

    readFile(relPath: string): string {
      return fs.readFileSync(path.resolve(dir, relPath), "utf8");
    },

    commit(message: string, paths?: string[]): string {
      if (paths && paths.length > 0) {
        runGit(["add", "--", ...paths]);
      } else {
        runGit(["add", "-A"]);
      }
      runGit(["commit", "-m", message]);
      const { stdout } = runGit(["rev-parse", "HEAD"]);
      return stdout.trim();
    },

    createBranch(branchName: string, startPoint?: string): void {
      const args = ["branch", branchName];
      if (startPoint) args.push(startPoint);
      runGit(args);
    },

    createWorktree(branchName: string, wtPath?: string): string {
      // Default target must not exist yet: git worktree add rejects
      // makeTmp's stamped dir, so use makeTmpPath instead.
      const targetPath = wtPath ?? makeTmpPath("factory-test-wt-");
      // Ensure branch exists or create it with -B
      runGit(["worktree", "add", "-B", branchName, targetPath, "HEAD"]);
      worktrees.push(targetPath);
      return targetPath;
    },
  };
}

/** Init `dir` on main with one README commit. */
function initRepo(dir: string, message: string): void {
  const runGit = makeGitRunner(dir);
  runGit(["init", "-b", "main"]);
  // One append to the .git/config written by git init, instead of six
  // `git config` spawns: each spawn costs seconds on loaded Windows
  // hosts and the template build runs inside a bounded beforeEach hook.
  // Background git tasks create and delete lock files under .git while
  // createTmpRepo copies the template, racing its readdir against lstat
  // (ENOENT on maintenance.lock failed the macOS gate). Copies inherit
  // .git/config, so disabling maintenance/gc here covers every repo.
  // Helper git runs with GIT_CONFIG_NOSYSTEM=1 (autocrlf off) while
  // product git ops inherit the host system config (autocrlf=true on
  // Windows checkouts), so a worktree checkout writes CRLF files that
  // the helper's status then reports as phantom modifications.
  // Repo-local config is inherited by every template copy and wins over
  // system and global, pinning byte-identical LF behavior on every host.
  // Host `commit.gpgsign` would otherwise sign every fixture and product
  // commit (one signer process each, and a prompt on a passphrase key).
  fs.appendFileSync(
    path.join(dir, ".git", "config"),
    "\n[user]\n\tname = Factory Test\n\temail = test@factory.local\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n\teol = lf\n",
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "README.md"), "# Test Repository\n", "utf8");
  runGit(["add", "README.md"]);
  runGit(["commit", "-m", message]);
}

/**
 * Initialised repos by commit message, built once per process and copied for
 * each caller. A template whose dir the file-end cleanup already removed is
 * rebuilt. Copies share the initial commit hash, so no test may rely on it
 * differing between repos.
 */
const templates = new Map<string, string>();

function templateFor(message: string): string {
  const known = templates.get(message);
  if (known && fs.existsSync(path.join(known, ".git"))) return known;
  const template = makeTmp("factory-test-repo-template-");
  initRepo(template, message);
  templates.set(message, template);
  return template;
}

/**
 * Copy a template repo, retrying transient ENOENTs: files under the
 * template's .git can vanish between the copy's readdir and lstat. The
 * destination is fresh, so retrying the whole copy over a partial one
 * is safe.
 */
function copyTemplateWithRetry(src: string, dest: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.cpSync(src, dest, { recursive: true });
      return;
    } catch (err: any) {
      if (err?.code !== "ENOENT" || attempt >= 5) throw err;
    }
  }
}

export function createTmpRepo(options?: {
  initialCommitMessage?: string;
  /** Create the repo at this fresh directory instead of a new temp dir. */
  dir?: string;
  /** Copy the shared Git template; false makes a plain directory with no Git state. */
  template?: boolean;
}): TmpRepo {
  let dir: string;
  if (options?.dir) {
    dir = path.resolve(options.dir);
    fs.mkdirSync(dir, { recursive: true });
  } else {
    dir = makeTmp("factory-test-repo-");
  }
  const worktrees: string[] = [];
  const runGit = makeGitRunner(dir);

  if (options?.template !== false) {
    copyTemplateWithRetry(
      templateFor(options?.initialCommitMessage ?? "Initial commit"),
      dir,
    );
  }
  fs.rmSync(path.join(dir, SCRATCH_OWNER_FILE), { force: true });

  const repo: TmpRepo = {
    dir,
    ...makeRepoOps(dir, worktrees, runGit),
    git: runGit,
    cleanup(): void {
      unregisterCleanup();
      if (options?.template !== false) removeWorktrees(worktrees, runGit);
      // Sibling worktree roots and dirs created alongside dir (e.g. dir-wt).
      removeSiblingDirs(dir);
      removeFactoryWorktrees(dir);
      sweepStaleProbeDirs();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };

  const unregisterCleanup = removeAtFileEnd(() => repo.cleanup());
  return repo;
}
