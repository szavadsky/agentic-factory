import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../core/fs.js";
import { git, GitError } from "../core/git/exec.js";
import {
  DASHBOARD_REDIRECT_REL_PATH,
  isPrivateArtifact,
} from "../core/git/private-artifacts.js";
import { type StatusEntry, porcelainStatus } from "../core/git/status.js";
import { KeyedMutex } from "../core/mutex.js";
import { readText } from "../core/records/io.js";
import type { ArtifactWriter } from "./store.js";
import type { ArtifactLocation } from "./types.js";

const GIT_REPO_IGNORE = [
  "# Factory artifact store: transcripts, logs and raw agent I/O never enter git.",
  "# The mechanical commit refuses these paths; this file keeps a stray `git add -A` out.",
  "sessions/",
  "logs/",
  "raw/",
  "STOP",
  DASHBOARD_REDIRECT_REL_PATH,
  "*.jsonl",
  "*.ndjson",
  "*.log",
  "*.tmp",
  "*.tmp.[0-9]*.*",
  "",
].join("\n");

/** The marker the folder backend writes into its root `.gitignore`. */
const FOLDER_IGNORE_MARKER = "# Factory goal records live here";

const ADD_BATCH = 200;

/** `git commit`'s summary line; `-c core.abbrev=40` makes the reported hash full length. */
const COMMIT_SUMMARY = /^\[.*? ([0-9a-f]{40})\]/m;

/** `git commit`'s "there was nothing to record" failure text (LC_ALL=C hardened). */
const NOTHING_TO_COMMIT =
  /\b(?:nothing to commit|nothing added to commit|no changes added to commit)\b/;

/** Porcelain entries that need `git add -A` before a pathspec-limited commit. */
function needsStaging(code: string): boolean {
  return (
    code === "??" ||
    code[0] === "A" ||
    code[0] === "R" ||
    code[0] === "C" ||
    code.includes("U")
  );
}

/** Staging an index-added worktree deletion removes the entry instead of committing it. */
function cancelsAfterStaging(code: string): boolean {
  return code === "AD";
}

/** Owned, non-private repo-relative paths named by one porcelain entry. */
function entryPaths(
  entry: StatusEntry,
  owns: (rel: string) => boolean,
): string[] {
  return [entry.path, entry.from].filter((rel): rel is string =>
    Boolean(rel && owns(rel) && !isPrivateArtifact(rel)),
  );
}

/** Paths this writer stages and paths scoped to its commit, sorted. */
function collectTargets(
  entries: readonly StatusEntry[],
  owns: (rel: string) => boolean,
): { stage: string[]; commit: string[] } {
  const stage = new Set<string>();
  const commit = new Set<string>();
  for (const entry of entries) {
    const stageEntry = needsStaging(entry.code);
    const cancels = cancelsAfterStaging(entry.code);
    for (const rel of entryPaths(entry, owns)) {
      if (stageEntry) stage.add(rel);
      if (!cancels) commit.add(rel);
    }
  }
  return { stage: [...stage].sort(), commit: [...commit].sort() };
}

async function stagePaths(
  checkout: string,
  paths: readonly string[],
): Promise<void> {
  for (const batch of chunks(paths, ADD_BATCH)) {
    await git(checkout, ["add", "-A", "--", ...batch]);
  }
}

function commitSha(checkout: string, stdout: string): string {
  const sha = COMMIT_SUMMARY.exec(stdout)?.[1];
  if (!sha) {
    throw new Error(
      `git commit in "${checkout}" reported no full commit hash:\n${stdout}`,
    );
  }
  return sha;
}

function isNothingToCommit(err: unknown): boolean {
  if (!(err instanceof GitError) || err.code !== 1) return false;
  return (
    NOTHING_TO_COMMIT.test(err.stdout) || NOTHING_TO_COMMIT.test(err.stderr)
  );
}

async function commitArtifacts(
  checkout: string,
  goal: string,
  paths: readonly string[],
): Promise<string | null> {
  const args = [
    "-c",
    "core.abbrev=40",
    "commit",
    "-m",
    `factory: ${goal} artifacts\n\n${STORE_COMMIT_TRAILER}: ${goal}`,
    "--only",
    "--",
    ...paths,
  ];
  try {
    const result = await git(checkout, args);
    return commitSha(checkout, result.stdout);
  } catch (err) {
    if (isNothingToCommit(err)) return null;
    throw err;
  }
}

/**
 * The trailer the store puts in every commit it authors. Landing checks read it
 * to tell a store write apart from an operator commit stacked with one.
 */
export const STORE_COMMIT_TRAILER = "Factory-Store-Commit";

/** Wall bound on remote git operations (`push` / `clone`) so a hanging remote cannot stall the store. */
export const DEFAULT_PUSH_TIMEOUT_SEC = 30;

/** One process-wide queue per artifact checkout: two goals share a store repo. */
export const checkoutQueues = new KeyedMutex();

/** Remote pushes serialize separately so a slow remote cannot block local commits. */
const pushQueues = new KeyedMutex();

export function chunks<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size)
    out.push(values.slice(i, i + size));
  return out;
}

/** `HEAD` of a checkout, or null when it has no commit yet. */
export async function headOf(dir: string): Promise<string | null> {
  const rev = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"], {
    allowFail: true,
  });
  return rev.code === 0 ? rev.stdout.trim() : null;
}

/** True when a checkout has commits origin has not seen, or the probe fails. */
async function hasUnpushedCommits(checkout: string): Promise<boolean> {
  if ((await headOf(checkout)) === null) return false;
  const probe = await git(
    checkout,
    ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"],
    { allowFail: true },
  );
  if (probe.code !== 0) return true;
  return Number(probe.stdout.trim()) > 0;
}

/**
 * One git-backed artifact tree. Every store mutation settles into a commit:
 * `same-repo` commits into the checkout that hosts the artifacts, `git-repo`
 * commits in the separate checkout and pushes it to the configured remote.
 * `--only` keeps an operator's unrelated staged work in the hosting checkout
 * out of the artifact commit.
 */
export class GitArtifactWriter implements ArtifactWriter {
  constructor(
    private readonly checkout: string,
    /** Repo-relative directory the store owns; `.` for a separate repo. */
    private readonly relRoot: string,
    private readonly remote: string | undefined,
    private readonly prepareCheckout: () => Promise<void>,
    private readonly pushTimeoutSec: number = DEFAULT_PUSH_TIMEOUT_SEC,
  ) {}

  async prepare(): Promise<void> {
    await this.prepareCheckout();
  }

  async commit(goal: string): Promise<string | null> {
    const sha = await this.commitLocal(goal);
    if (this.remote) {
      await pushQueues.runExclusive(this.checkout, () => this.pushPending());
    }
    return sha;
  }

  private async commitLocal(goal: string): Promise<string | null> {
    return checkoutQueues.runExclusive(this.checkout, async () => {
      const entries = await porcelainStatus(this.checkout, {
        ...(this.relRoot === "." ? {} : { pathspec: this.relRoot }),
      });
      const own = (rel: string) => this.owns(rel);
      const { stage, commit } = collectTargets(entries, own);
      if (stage.length === 0 && commit.length === 0) return null;
      await stagePaths(this.checkout, stage);
      if (commit.length === 0) return null;
      return commitArtifacts(this.checkout, goal, commit);
    });
  }

  private async pushPending(): Promise<void> {
    if (!(await hasUnpushedCommits(this.checkout))) return;
    await git(this.checkout, ["push", "origin", "HEAD"], {
      timeoutSec: this.pushTimeoutSec,
    });
  }

  private owns(rel: string): boolean {
    if (this.relRoot === ".") return !rel.startsWith(".git/");
    return rel === this.relRoot || rel.startsWith(`${this.relRoot}/`);
  }
}

/** A git-repo checkout that is absent is cloned; without a remote it is born empty. */
async function openCheckout(
  root: string,
  remote: string | undefined,
  pushTimeoutSec: number,
): Promise<void> {
  if (fs.existsSync(path.join(root, ".git"))) {
    if (remote) await ensureOrigin(root, remote);
    return;
  }
  if (fs.existsSync(root) && (await fs.promises.readdir(root)).length > 0) {
    throw new Error(
      `artifacts.root "${root}" exists, is not a git repository, and is not empty`,
    );
  }
  await fs.promises.mkdir(path.dirname(root), { recursive: true });
  if (remote) {
    await git(path.dirname(root), ["clone", remote, root], {
      timeoutSec: pushTimeoutSec,
    });
    await ensureOrigin(root, remote);
  } else {
    await fs.promises.mkdir(root, { recursive: true });
    await git(root, ["init", "-b", "main"]);
  }
}

async function ensureOrigin(root: string, remote: string): Promise<void> {
  const current = await git(root, ["remote", "get-url", "origin"], {
    allowFail: true,
  });
  if (current.code !== 0) {
    await git(root, ["remote", "add", "origin", remote]);
  } else if (current.stdout !== remote) {
    await git(root, ["remote", "set-url", "origin", remote]);
    await clearOriginRefs(root);
  }
}

/** Best-effort removal of origin-tracking refs after the remote URL changes. */
async function clearOriginRefs(root: string): Promise<void> {
  const refs = await git(
    root,
    ["for-each-ref", "--format=%(refname)", "refs/remotes/origin"],
    { allowFail: true },
  );
  if (refs.code !== 0) return;
  for (const ref of refs.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)) {
    await git(root, ["update-ref", "-d", ref], { allowFail: true });
  }
}

/** A separate artifact repository: clone/init, then keep the private ignore. */
export async function prepareGitRepo(
  location: ArtifactLocation,
  pushTimeoutSec: number,
): Promise<void> {
  await openCheckout(location.root, location.remote, pushTimeoutSec);
  const ignore = path.join(location.root, ".gitignore");
  if (!fs.existsSync(ignore)) {
    await fs.promises.writeFile(ignore, GIT_REPO_IGNORE, "utf8");
  }
}

/**
 * A same-repo root keeps the factory's own ignore current. The folder backend's
 * `*` marker would keep every artifact out of git, so it is replaced; any other
 * ignore file is left to its owner.
 */
export async function prepareSameRepo(root: string): Promise<void> {
  const ignore = path.join(root, ".gitignore");
  let text: string | null = null;
  try {
    text = await readText(ignore);
  } catch (err) {
    if (!isENOENT(err)) throw err;
  }
  if (text === null || text.startsWith(FOLDER_IGNORE_MARKER)) {
    await fs.promises.mkdir(root, { recursive: true });
    await fs.promises.writeFile(ignore, GIT_REPO_IGNORE, "utf8");
  }
}
