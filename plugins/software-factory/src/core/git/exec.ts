import os from "node:os";
import path from "node:path";
import {
  claimLock,
  type HeldLock,
  holderGone,
  processIdentity,
  releaseLock,
} from "@osdlc/file-lock";
import { canonicalPath } from "../fs.js";
import { KeyedMutex } from "../mutex.js";
import { runProcess } from "../proc.js";
import type { GitResult } from "./types.js";

export class GitError extends Error {
  constructor(
    public readonly command: string,
    public readonly code: number | null,
    public readonly stderr: string,
    public readonly stdout: string = "",
  ) {
    super(`git ${command} failed with exit code ${code}:\n${stderr}`);
    this.name = "GitError";
  }
}

interface GitOptions {
  allowFail?: boolean;
  input?: string;
  env?: Record<string, string>;
  stripNewline?: boolean;
  /** Wall bound; a timed-out command fails like a nonzero exit. */
  timeoutSec?: number;
  /**
   * Per-stream capture ceiling forwarded to the process runner; callers that
   * consume stdout as complete inventory evidence pass a ceiling beyond any
   * expected listing and check `outputDroppedBytes`.
   */
  maxOutputBytes?: number;
}

const DEFAULT_FACTORY_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: "Software Factory",
  GIT_AUTHOR_EMAIL: "factory@local",
  GIT_COMMITTER_NAME: "Software Factory",
  GIT_COMMITTER_EMAIL: "factory@local",
};

const IDENTITY_KEYS = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;

function hasFullIdentityEnv(env: Record<string, string> | undefined): boolean {
  return IDENTITY_KEYS.every((key) => env?.[key] !== undefined);
}

// Serializes `git worktree` admin commands (add/remove/list/...) per
// repository: concurrent ones corrupt the shared admin dir (prune removes an
// in-flight add's entry, list reads a half-written one). The process-local
// mutex orders callers here; a lock file in the repo's common git dir extends
// the exclusion across processes and keys linked worktrees and subdirs like the
// repository root.
const worktreeAdminLocks = new KeyedMutex();

const WORKTREE_LOCK_FILE = "factory-worktree-admin.lock";
const WORKTREE_LOCK_POLL_MS = 20;
const CORRUPT_LOCK_GRACE_MS = 5_000;

interface WorktreeAdminLock {
  pid: number;
  host: string;
  startedAt?: string;
}

const worktreeLockHolderGone = holderGone<WorktreeAdminLock>((content) => [
  { pid: content.pid, startedAt: content.startedAt },
]);

function worktreeLockIsStale(held: HeldLock<WorktreeAdminLock>): boolean {
  if (held.content === null) {
    return Date.now() - held.mtimeMs >= CORRUPT_LOCK_GRACE_MS;
  }
  const host = held.content.host;
  if (typeof host === "string" && host !== os.hostname()) return false;
  return worktreeLockHolderGone(held);
}

const HARDENED_GIT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
  GIT_PAGER: "cat",
  PAGER: "cat",
  LC_ALL: "C",
  // Read probes (status, diff) would otherwise refresh the index under
  // index.lock; the merge queue resets the same integration checkout, so a
  // probe holding the lock turns a merge into "Unable to create index.lock".
  GIT_OPTIONAL_LOCKS: "0",
};

// Cache of repo-identity probes per resolved cwd. A probe costs one
// `git config` spawn, so resolve once per directory instead of per call.
const identityCache = new Map<string, boolean>();

// Cache of repo common-dir probes per resolved cwd, shared by concurrent
// callers in one cwd. A worktree admin call spends one `git rev-parse`
// spawn to key the lock once per directory.
const commonDirCache = new Map<string, Promise<string | undefined>>();

/**
 * Checks whether the repo in `cwd` already has user.name and user.email configured.
 * Result is cached per directory for the process lifetime.
 */
async function hasRepoIdentity(cwd: string): Promise<boolean> {
  const key = path.resolve(cwd);
  const cached = identityCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const result = await probeRepoIdentity(cwd);
  identityCache.set(key, result);
  return result;
}

async function probeRepoIdentity(cwd: string): Promise<boolean> {
  const result = await runProcess({
    cmd: [
      "git",
      "config",
      "--local",
      "-z",
      "--get-regexp",
      "^user\\.(name|email)$",
    ],
    cwd,
    env: HARDENED_GIT_ENV,
  });
  if (result.code !== 0) {
    return false;
  }

  const values = new Map<string, string>();
  for (const entry of result.stdout.split("\0")) {
    const separator = entry.indexOf("\n");
    if (separator === -1) {
      continue;
    }
    values.set(entry.slice(0, separator), entry.slice(separator + 1));
  }

  return (
    Boolean(values.get("user.name")?.trim()) &&
    Boolean(values.get("user.email")?.trim())
  );
}

/**
 * Keeps the dropped-bytes evidence beside stdout/stderr/code only when the
 * bounded capture actually dropped bytes.
 */
function droppedBytesField(res: { outputDroppedBytes?: number }): {
  outputDroppedBytes?: number;
} {
  return res.outputDroppedBytes !== undefined
    ? { outputDroppedBytes: res.outputDroppedBytes }
    : {};
}

/**
 * The repository's common git dir for `cwd`, shared by its main checkout,
 * linked worktrees and subdirectories; undefined outside a repository.
 */
async function repoCommonDir(
  cwd: string,
  env: Record<string, string>,
): Promise<string | undefined> {
  const cacheKey = canonicalPath(cwd);
  const cached = commonDirCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const promise = probeRepoCommonDir(cwd, env).then((result) => {
    if (result === undefined) {
      commonDirCache.delete(cacheKey);
    }
    return result;
  });
  commonDirCache.set(cacheKey, promise);
  return promise;
}

async function probeRepoCommonDir(
  cwd: string,
  env: Record<string, string>,
): Promise<string | undefined> {
  const probe = await runProcess({
    cmd: ["git", "rev-parse", "--git-common-dir"],
    cwd,
    env,
  });
  if (probe.code !== 0) {
    return undefined;
  }
  const reported = probe.stdout.trim();
  if (!reported) {
    return undefined;
  }
  return canonicalPath(path.resolve(cwd, reported));
}

/** Claims the worktree admin lock, waiting out a live holder or taking over a dead one. */
async function acquireWorktreeLock(lockPath: string): Promise<string> {
  const startedAt = processIdentity(process.pid);
  const content: WorktreeAdminLock = {
    pid: process.pid,
    host: os.hostname(),
    ...(startedAt !== null ? { startedAt } : {}),
  };
  for (;;) {
    const claim = claimLock<WorktreeAdminLock>(lockPath, content, {
      isStale: worktreeLockIsStale,
    });
    if (claim.ok) {
      return claim.token;
    }
    await Bun.sleep(WORKTREE_LOCK_POLL_MS);
  }
}

/** Holds both the per-process mutex and the shared lock file for one admin command. */
async function withWorktreeAdminLock(
  cwd: string,
  env: Record<string, string>,
  run: () => ReturnType<typeof runProcess>,
): ReturnType<typeof runProcess> {
  const commonDir = await repoCommonDir(cwd, env);
  const key = commonDir ?? canonicalPath(cwd);
  return worktreeAdminLocks.runExclusive(key, async () => {
    if (commonDir === undefined) {
      return run();
    }
    const lockPath = path.join(commonDir, WORKTREE_LOCK_FILE);
    const token = await acquireWorktreeLock(lockPath);
    try {
      return await run();
    } finally {
      releaseLock(lockPath, token);
    }
  });
}

/**
 * `worktree list` dies when a concurrent `worktree add`, e.g. another goal's
 * launch, touches its admin entry between the check and the read (a removed
 * `locked` marker or a not-yet-written `commondir`); only that failure is
 * run again.
 */
async function pastWorktreeListRace(
  args: readonly string[],
  run: () => ReturnType<typeof runProcess>,
): ReturnType<typeof runProcess> {
  let res = await run();
  if (args[0] !== "worktree" || args[1] !== "list") return res;
  const raced =
    /failed to read ['"]?[^'"\n]*worktrees[\\/][^'"\n]*(?:locked|commondir)/;
  for (let retry = 1; retry <= 5 && raced.test(res.stderr); retry++) {
    await Bun.sleep(retry * 10);
    res = await run();
  }
  return res;
}

function runGitCommand(
  cwd: string,
  args: readonly string[],
  env: Record<string, string>,
  run: () => ReturnType<typeof runProcess>,
): ReturnType<typeof runProcess> {
  return args[0] === "worktree" ? withWorktreeAdminLock(cwd, env, run) : run();
}

/**
 * Executes a hardened git command.
 * - Always prepends: -c gc.auto=0 -c maintenance.auto=false -c core.quotepath=off -c advice.detachedHead=false
 * - Disables repo hooks (core.hooksPath=/dev/null) so target-repo pre-commit/
 *   commit-msg hooks can never reject, hang, or rewrite engine commits/merges
 * - Hardened environment: GIT_TERMINAL_PROMPT=0, GIT_EDITOR=true, no pager, LC_ALL=C
 * - Uses factory identity via GIT_AUTHOR / GIT_COMMITTER env if repo has no user.name/email
 *   (probed once per directory and cached, but skipped when the caller supplies
 *   full author/committer env)
 * - Trims trailing newline from stdout by default unless `stripNewline: false`
 * - Throws GitError on failure unless allowFail: true
 */
export async function git(
  cwd: string,
  args: string[],
  opts?: GitOptions,
): Promise<GitResult> {
  const baseArgs = [
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "core.quotepath=off",
    "-c",
    "advice.detachedHead=false",
    "-c",
    "core.hooksPath=/dev/null",
    ...args,
  ];

  let identityEnv: Record<string, string> = {};
  if (!hasFullIdentityEnv(opts?.env) && !(await hasRepoIdentity(cwd))) {
    identityEnv = DEFAULT_FACTORY_IDENTITY;
  }

  const mergedEnv: Record<string, string> = {
    ...HARDENED_GIT_ENV,
    ...identityEnv,
    ...(opts?.env ?? {}),
  };

  const run = () =>
    pastWorktreeListRace(args, () =>
      runProcess({
        cmd: ["git", ...baseArgs],
        cwd,
        env: mergedEnv,
        stdin: opts?.input,
        timeoutSec: opts?.timeoutSec,
        maxOutputBytes: opts?.maxOutputBytes,
      }),
    );

  const res = await runGitCommand(cwd, args, mergedEnv, run);

  const rawStdout = res.stdout;
  const stdout =
    (opts?.stripNewline ?? true) ? rawStdout.replace(/\r?\n$/, "") : rawStdout;
  const cleanupSuffix = res.cleanupUnresolved
    ? `; ${res.cleanupUnresolved}`
    : "";
  const timeoutError = res.timedOut
    ? `git ${args[0]} timed out after ${opts?.timeoutSec}s${cleanupSuffix}`
    : undefined;
  const stderr = timeoutError
    ? `${res.stderr.trimEnd()}${res.stderr.trim() ? "\n" : ""}${timeoutError}`
    : res.cleanupUnresolved
      ? `${res.stderr.trimEnd()}${res.stderr.trim() ? "\n" : ""}${res.cleanupUnresolved}`
      : res.stderr;
  const code = res.timedOut || res.aborted || res.code === null ? 1 : res.code;

  if ((code !== 0 || res.timedOut) && !opts?.allowFail) {
    throw new GitError(args.join(" "), code, stderr, stdout);
  }

  return {
    stdout,
    stderr,
    code,
    ...droppedBytesField(res),
  };
}
