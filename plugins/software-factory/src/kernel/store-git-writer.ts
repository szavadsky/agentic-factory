import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../core/fs.js";
import { git } from "../core/git/exec.js";
import { isPrivateArtifact } from "../core/git/private-artifacts.js";
import { porcelainStatus } from "../core/git/status.js";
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
      const changed = await this.changedPaths();
      if (changed.length === 0) return null;
      for (const batch of chunks(changed, ADD_BATCH)) {
        await git(this.checkout, ["add", "-A", "--", ...batch]);
      }
      const staged = (
        await git(this.checkout, [
          "diff",
          "--cached",
          "--name-only",
          "-z",
          "--",
          ...changed,
        ])
      ).stdout
        .split("\0")
        .filter(Boolean);
      if (staged.length === 0) return null;
      await git(this.checkout, [
        "commit",
        "-m",
        `factory: ${goal} artifacts\n\n${STORE_COMMIT_TRAILER}: ${goal}`,
        "--only",
        "--",
        ...staged,
      ]);
      return (await git(this.checkout, ["rev-parse", "HEAD"])).stdout;
    });
  }

  private async pushPending(): Promise<void> {
    if (!(await hasUnpushedCommits(this.checkout))) return;
    await git(this.checkout, ["push", "origin", "HEAD"], {
      timeoutSec: this.pushTimeoutSec,
    });
  }

  private async changedPaths(): Promise<string[]> {
    const entries = await porcelainStatus(this.checkout, {
      ...(this.relRoot === "." ? {} : { pathspec: this.relRoot }),
    });
    const paths = new Set<string>();
    for (const entry of entries) {
      for (const rel of [entry.path, entry.from]) {
        if (rel && this.owns(rel) && !isPrivateArtifact(rel)) paths.add(rel);
      }
    }
    return [...paths].sort();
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
