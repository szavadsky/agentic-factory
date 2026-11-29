import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../core/fs.js";
import { git, GitError } from "../core/git/exec.js";
import { hostOs } from "../core/os/index.js";
import { porcelainStatus } from "../core/git/status.js";
import { KeyedMutex } from "../core/mutex.js";
import { isPrivateArtifact } from "../core/git/private-artifacts.js";
import { logger } from "../core/logger.js";
import { makeCause } from "./cause.js";
import { type ArtifactWriter, createFolderStore } from "./store.js";
import type {
  LandStoreOptions,
  LandStoreResult,
  StorePickConflict,
} from "./store-backend-types.js";
export type {
  LandStoreOptions,
  LandStoreResult,
  StorePickConflict,
} from "./store-backend-types.js";
import type {
  ArtifactLocation,
  ArtifactStore,
  GoalPaths,
  TaskTypeDefinition,
} from "./types.js";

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
  "",
].join("\n");

/** The marker the folder backend writes into its root `.gitignore`. */
const FOLDER_IGNORE_MARKER = "# Factory goal records live here";

const ADD_BATCH = 200;
const PICK_BATCH = 200;

/**
 * The trailer the store puts in every commit it authors. Containment reads it
 * to tell a store write apart from an operator commit stacked with one.
 */
export const STORE_COMMIT_TRAILER = "Factory-Store-Commit";

function chunks<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size)
    out.push(values.slice(i, i + size));
  return out;
}

/** One process-wide queue per artifact checkout: two goals share a store repo. */
const checkoutQueues = new KeyedMutex();

/**
 * One git-backed artifact tree. Every store mutation settles into a commit:
 * `same-repo` commits into the checkout that hosts the artifacts, `git-repo`
 * commits in the separate checkout and pushes it to the configured remote.
 * `--only` keeps an operator's unrelated staged work in the hosting checkout
 * out of the artifact commit.
 */
class GitArtifactWriter implements ArtifactWriter {
  constructor(
    private readonly checkout: string,
    /** Repo-relative directory the store owns; `.` for a separate repo. */
    private readonly relRoot: string,
    private readonly remote: string | undefined,
    private readonly prepareCheckout: () => Promise<void>,
  ) {}

  async prepare(): Promise<void> {
    await this.prepareCheckout();
  }

  async commit(goal: string): Promise<string | null> {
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
      const sha = (await git(this.checkout, ["rev-parse", "HEAD"])).stdout;
      if (this.remote) await git(this.checkout, ["push", "origin", "HEAD"]);
      return sha;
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
    await git(path.dirname(root), ["clone", remote, root]);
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
  }
}

/** A separate artifact repository: clone/init, then keep the private ignore. */
async function prepareGitRepo(location: ArtifactLocation): Promise<void> {
  await openCheckout(location.root, location.remote);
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
async function prepareSameRepo(root: string): Promise<void> {
  const ignore = path.join(root, ".gitignore");
  let text: string | null = null;
  try {
    text = await fs.promises.readFile(ignore, "utf8");
  } catch (err) {
    if (!isENOENT(err)) throw err;
  }
  if (text === null || text.startsWith(FOLDER_IGNORE_MARKER)) {
    await fs.promises.mkdir(root, { recursive: true });
    await fs.promises.writeFile(ignore, GIT_REPO_IGNORE, "utf8");
  }
}

/** The goal a store commit trailer names, or null for a commit nobody authored. */
function storeGoal(message: string): string | null {
  const trailer = new RegExp(`^${STORE_COMMIT_TRAILER}: (.+)$`, "m");
  const found = trailer.exec(message);
  return found?.[1] ? found[1].trim() : null;
}

/** `HEAD` of a checkout, or null when it has no commit yet. */
async function headOf(dir: string): Promise<string | null> {
  const found = await git(dir, ["rev-parse", "--verify", "HEAD"], {
    allowFail: true,
  });
  return found.code === 0 ? found.stdout.trim() : null;
}

/** Source commits already replayed onto the branch, by the `-x` trailer. */
async function landedSources(
  checkout: string,
  head: string,
): Promise<Set<string>> {
  const log = await git(checkout, ["log", "--format=%B%x00", head], {
    stripNewline: false,
  });
  const marker = /\(cherry picked from commit ([0-9a-f]{40})\)/g;
  return new Set(
    [...log.stdout.matchAll(marker)].map((found) => found[1] as string),
  );
}

/**
 * This goal's store commits that the branch has not seen: the base range
 * excludes what the branch already merged, `landed` excludes what it already
 * replayed with a new sha. Oldest first so the writes apply in order.
 */
async function pendingStoreCommits(
  checkout: string,
  branchHead: string,
  source: string,
  goal: string,
  landed: ReadonlySet<string>,
): Promise<string[]> {
  const log = await git(
    checkout,
    ["log", "--reverse", "--format=%H%x00%B%x00", source, "--not", branchHead],
    { stripNewline: false, allowFail: true },
  );
  if (log.code !== 0) return [];
  const tokens = log.stdout.split("\0");
  const pending: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const sha = tokens[i]!.trim();
    const body = tokens[i + 1] ?? "";
    if (sha === "" || landed.has(sha)) continue;
    if (storeGoal(body) !== goal) continue;
    pending.push(sha);
  }
  return pending;
}

/** Step name for a store commit cherry-pick that conflicted during landing. */
export const STORE_PICK_STEP = "store-pick";

/** True when a commit message carries the store's attribution trailer. */
export function hasStoreCommitTrailer(message: string): boolean {
  const marker = `${STORE_COMMIT_TRAILER}: `;
  return message.split("\n").some((line) => line.startsWith(marker));
}

function formatConflictDetail(conflict: StorePickConflict): string {
  const target =
    conflict.paths.length > 0
      ? `in ${conflict.paths.join(", ")}`
      : conflict.detail || "git reported no unmerged paths";
  return `cherry-pick of store commit ${conflict.sha} conflicted ${target}; commit kept for repair`;
}

/** Picks one store commit, returning its conflict instead of throwing for it. */
async function pickStoreCommit(
  checkout: string,
  sha: string,
): Promise<StorePickConflict | null> {
  const pick = await git(checkout, ["cherry-pick", "-x", "-X", "theirs", sha], {
    allowFail: true,
  });
  if (pick.code === 0) return null;
  if (/is now empty/i.test(pick.stderr)) {
    await git(checkout, ["cherry-pick", "--skip"], { allowFail: true });
    return null;
  }
  const pickHead = await git(
    checkout,
    ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"],
    { allowFail: true },
  );
  const unmerged = await git(
    checkout,
    ["diff", "--name-only", "--diff-filter=U"],
    { allowFail: true },
  );
  const conflictPaths = unmerged.stdout
    .split("\n")
    .map((p) => p.trim())
    .filter(Boolean)
    .sort();
  await git(checkout, ["cherry-pick", "--abort"], { allowFail: true });
  if (pickHead.code !== 0 && conflictPaths.length === 0) {
    throw new GitError(
      `cherry-pick ${sha}`,
      pick.code,
      pick.stderr,
      pick.stdout,
    );
  }
  return {
    sha,
    paths: conflictPaths,
    detail: (pick.stderr || pick.stdout).trim(),
  };
}

async function recordStorePickConflicts(
  store: ArtifactStore | undefined,
  iteration: number,
  conflicts: readonly StorePickConflict[],
): Promise<void> {
  if (conflicts.length === 0) return;
  const recorded = new Set(
    store
      ? (await store.listRecords())
          .filter(
            (r) =>
              r.step === STORE_PICK_STEP &&
              r.ok === false &&
              r.commit !== undefined,
          )
          .map((r) => r.commit as string)
      : [],
  );
  for (const conflict of conflicts) {
    const detail = formatConflictDetail(conflict);
    if (store && !recorded.has(conflict.sha)) {
      await store.appendRecord(
        {
          iteration,
          step: STORE_PICK_STEP,
          round: 1,
          actor: "script",
          commit: conflict.sha,
        },
        { ok: false, cause: makeCause("conflict", detail) },
      );
      recorded.add(conflict.sha);
      logger.warn(`[factory] ${detail}`);
    } else if (!store) {
      logger.warn(`[factory] ${detail}`);
    }
  }
}

/**
 * Lands the goal's store commits on the goal branch, returning both the SHAs
 * that landed and any conflicting commits that were aborted and kept for repair.
 */
export async function landStoreCommitsWithReport(
  paths: GoalPaths,
  opts?: LandStoreOptions,
): Promise<LandStoreResult> {
  if (paths.artifacts.backend !== "same-repo") {
    return { landed: [], conflicts: [] };
  }
  const checkout = paths.goalCheckout;
  if (!fs.existsSync(path.join(checkout, ".git"))) {
    return { landed: [], conflicts: [] };
  }
  const branch = await git(checkout, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFail: true,
  });
  const on = branch.stdout.trim();
  if (on !== paths.integrationBranch) {
    // Landing anywhere else would put the goal's artifacts on a throwaway head.
    // Do not spawn a checkout here: the integration path owns that lifecycle.
    throw new Error(
      `same-repo artifacts cannot land: ${checkout} is on "${on || "a detached HEAD"}", not "${paths.integrationBranch}"`,
    );
  }
  const goal = path.basename(paths.goalDir);
  const result = await checkoutQueues.runExclusive(checkout, async () => {
    const branchHead = await headOf(checkout);
    const source = await headOf(paths.repoRoot);
    if (branchHead === null || source === null) {
      return { landed: [] as string[], conflicts: [] as StorePickConflict[] };
    }
    const landedSet = await landedSources(checkout, branchHead);
    const pending = await pendingStoreCommits(
      checkout,
      branchHead,
      source,
      goal,
      landedSet,
    );
    const landed: string[] = [];
    const conflicts: StorePickConflict[] = [];
    for (const batch of chunks(pending, PICK_BATCH)) {
      // A batched cherry-pick saves a git process per commit, but a failed
      // sequence does not say which commit caused it and leaves sequencer
      // state behind. Abort it, then replay the batch one commit at a time so
      // each conflict can be reported and the remaining commits still land.
      const picked = await git(
        checkout,
        ["cherry-pick", "-x", "-X", "theirs", ...batch],
        { allowFail: true },
      );
      if (picked.code === 0) {
        landed.push(...batch);
        continue;
      }
      await git(checkout, ["cherry-pick", "--abort"], { allowFail: true });
      for (const sha of batch) {
        const conflict = await pickStoreCommit(checkout, sha);
        if (conflict) conflicts.push(conflict);
        else landed.push(sha);
      }
    }
    return { landed, conflicts };
  });
  await recordStorePickConflicts(
    opts?.store,
    opts?.iteration ?? 0,
    result.conflicts,
  );
  return result;
}

/**
 * Lands the goal's store commits on the goal branch. `same-repo` writes every
 * artifact into the operator's checkout; the branch the integration owns is
 * where those writes become its history, replayed in order and attributed to
 * the store. A missing checkout or branch has nothing to land yet.
 *
 * A conflicting hunk resolves to the landing: a moved branch head keeps its
 * unrelated store work, and the live write is what settles on top of it. A
 * structural cherry-pick conflict is aborted, recorded, and skipped so the
 * commit remains on the store branch for repair and the launch proceeds.
 */
export async function landStoreCommits(
  paths: GoalPaths,
  opts?: LandStoreOptions,
): Promise<string[]> {
  const result = await landStoreCommitsWithReport(paths, opts);
  return result.landed;
}

/**
 * The store for the backend the repo config selected. The folder backend keeps
 * artifacts in an ignored directory; the two git backends settle every write
 * into a commit, so no orchestration artifact is left unmerged on a branch.
 */
export function createArtifactStore(
  paths: GoalPaths,
  taskTypes: Record<string, TaskTypeDefinition>,
): ArtifactStore {
  const location = paths.artifacts;
  if (location.backend === "folder") {
    return createFolderStore(
      paths.goalDir,
      location.root,
      taskTypes,
      undefined,
      paths.recordsDir,
    );
  }
  if (location.backend === "same-repo") {
    const relRoot = hostOs().repoPath(
      path.relative(paths.repoRoot, location.root),
    );
    return createFolderStore(
      paths.goalDir,
      undefined,
      taskTypes,
      new GitArtifactWriter(paths.repoRoot, relRoot, undefined, () =>
        prepareSameRepo(location.root),
      ),
      paths.recordsDir,
    );
  }
  return createFolderStore(
    paths.goalDir,
    undefined,
    taskTypes,
    new GitArtifactWriter(location.root, ".", location.remote, () =>
      prepareGitRepo(location),
    ),
    paths.recordsDir,
  );
}
