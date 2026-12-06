/** Containment breaches: integration, store commits, outside writes and task branches. */

import path from "node:path";
import { repositoryId } from "../config/paths.js";
import { runtimeLivenessContext } from "../record-ownership.js";
import { git } from "../../core/git/exec.js";
import { hasStoreCommitTrailer } from "../store-backend.js";
import { makeCause } from "../cause.js";
import type { KernelRuntime, StepRecord } from "../types.js";
import type {
  ContainmentOptions,
  ContainmentSnapshot,
  MoveExplained,
  RepoWorktreeState,
} from "./types.js";
import {
  appendContainmentIncident,
  checkoutWritesAt,
  openCheckoutWrites,
  outsideWorktreesState,
  worktreeState,
} from "./containment-state.js";
import { integrationHead, repoFor } from "./checkout.js";
import {
  combinedOutsideBreaches,
  integrationBreaches,
  outsideBreaches,
  repoCheckoutStates,
  repoRootStates,
  taskWorktreeRepos,
} from "./containment-repos.js";
import { taskSlugForWorktree, taskWorktreesRoot } from "./names.js";

/**
 * The worktree a turn runs in is the only place it may change (implementer.md).
 * The integration checkouts and main checkouts are shared surfaces whose
 * unexplained changes become `outside-change` incidents instead of parking
 * unrelated turns. Sibling task worktrees belong to other live turns and are
 * not attributed here.
 */
export async function containmentSnapshot(
  runtime: KernelRuntime,
  taskWorktree: string,
): Promise<ContainmentSnapshot> {
  const at = new Date().toISOString();
  const worktreeRepos = await taskWorktreeRepos(runtime, taskWorktree);
  const worktreePaths = worktreeRepos.map((repo) => repo.path);
  const worktrees: RepoWorktreeState[] = [];
  for (const repo of worktreeRepos) {
    worktrees.push({
      repoRoot: repo.repoRoot,
      path: repo.path,
      ...(await worktreeState(repo.path)),
    });
  }
  const primaryWorktree =
    worktrees.find(
      (worktree) => path.resolve(worktree.path) === path.resolve(taskWorktree),
    ) ?? worktrees[0]!;
  const roots = await repoRootStates(runtime);
  const root =
    roots.find(
      (entry) =>
        path.resolve(entry.repoRoot) === path.resolve(runtime.paths.repoRoot),
    ) ?? roots[0]!;
  const checkouts = await repoCheckoutStates(runtime);
  const primaryCheckout =
    checkouts.find(
      (entry) =>
        path.resolve(entry.path) === path.resolve(runtime.paths.goalCheckout),
    ) ?? checkouts[0];
  const combinedPath =
    worktreePaths.length > 1
      ? taskWorktreesRoot(runtime, taskSlugForWorktree(runtime, taskWorktree))
      : undefined;
  return {
    branch: primaryWorktree.branch,
    at,
    integration:
      primaryCheckout?.integration ?? (await integrationHead(runtime)),
    root,
    checkout: primaryCheckout?.state ?? {
      branch: "",
      head: "",
      entries: [],
    },
    worktrees,
    roots,
    checkouts,
    ...(combinedPath === undefined
      ? {}
      : {
          combined: {
            path: combinedPath,
            outside: outsideWorktreesState(
              combinedPath,
              worktreePaths,
              runtime.configs.repo.containment,
            ),
          },
        }),
  };
}

/** True when a commit body carries the store's attribution trailer. */
function storeAuthored(message: string): boolean {
  return hasStoreCommitTrailer(message);
}

/** True when the commit changes at least one path and every path is declared. */
async function commitOnlyTouches(
  goalCheckout: string,
  commit: string,
  paths: ReadonlySet<string>,
): Promise<boolean> {
  // `diff-tree -z` reports both sides of a rename and never C-quotes a path,
  // so a quote or backslash in the name compares equal to the declared path.
  const diff = await git(
    goalCheckout,
    [
      "diff-tree",
      "--root",
      "-r",
      "--name-only",
      "-z",
      "--no-commit-id",
      commit,
    ],
    { allowFail: true },
  );
  if (diff.code !== 0) return false;
  const changed = diff.stdout.split("\0").filter((file) => file !== "");
  return changed.length > 0 && changed.every((file) => paths.has(file));
}

/**
 * True when every commit from the snapshot head to now is a recorded merge or
 * intent commit, the store's own landing, or a commit that only writes a path
 * an intent turn declared. A same-repo store replays its writes onto the goal
 * branch after a merge, so that head move is the store's, not the turn's.
 */
async function landingExplains(
  goalCheckout: string,
  from: string,
  to: string,
  recordedCommits: ReadonlySet<string>,
  writes: ReadonlySet<string>,
): Promise<boolean> {
  if (from === "" || to === "" || from === to) return false;
  const reachable = await git(
    goalCheckout,
    ["merge-base", "--is-ancestor", from, to],
    { allowFail: true },
  );
  if (reachable.code !== 0) return false;
  const log = await git(
    goalCheckout,
    ["log", "--format=%H%x00%B%x00", `${from}..${to}`],
    { stripNewline: false, allowFail: true },
  );
  if (log.code !== 0) return false;
  const tokens = log.stdout.split("\0");
  let seen = 0;
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const sha = tokens[i]!.trim();
    if (sha === "") continue;
    seen += 1;
    if (recordedCommits.has(sha) || storeAuthored(tokens[i + 1] ?? ""))
      continue;
    if (writes.size > 0 && (await commitOnlyTouches(goalCheckout, sha, writes)))
      continue;
    return false;
  }
  return seen > 0;
}

/** The branch-identity breaches, one per repo worktree that left its branch. */
async function taskBranchBreaches(
  taskWorktree: string,
  expectedBranch: string,
  snapshot: ContainmentSnapshot,
): Promise<string[]> {
  const starts: RepoWorktreeState[] = snapshot.worktrees?.length
    ? [...snapshot.worktrees]
    : [
        {
          repoRoot: "",
          path: taskWorktree,
          branch: snapshot.branch,
          head: "",
          entries: [],
        },
      ];
  const multiple = starts.length > 1;
  const breaches: string[] = [];
  for (const start of starts) {
    const branch = await git(
      start.path,
      ["rev-parse", "--abbrev-ref", "HEAD"],
      {
        allowFail: true,
      },
    );
    const now = branch.stdout.trim();
    if (start.branch === expectedBranch && now === expectedBranch) continue;
    breaches.push(
      `HEAD is on "${now || "detached"}", not the task branch "${expectedBranch}"${multiple ? ` in ${start.path}` : ""}`,
    );
  }
  return breaches;
}

/** Shared-surface moves a turn cannot have made: one incident record per surface. */
async function recordOutsideChanges(
  runtime: KernelRuntime,
  taskWorktree: string,
  records: readonly StepRecord[],
  outside: readonly string[],
): Promise<void> {
  if (outside.length === 0) return;
  const slug = taskSlugForWorktree(runtime, taskWorktree);
  for (const detail of outside) {
    await appendContainmentIncident(
      runtime,
      taskWorktree,
      records,
      makeCause("outside-change", detail),
      slug,
    );
  }
}

/**
 * The predicates that read a checkout move as the queue's, the store's or the
 * intent turn's. Both `commit` and every `refMoves[].to` on a successful
 * merge or intent record explain the head move in its repo.
 */
function moveExplanations(
  records: StepRecord[] | undefined,
  from: string,
  cwd: string,
  writes: ReadonlySet<string>,
): {
  mergeExplains: (commit: string) => boolean;
  explained: MoveExplained;
} {
  // A same-repo store landing can stack on a merge or an intent commit, so
  // both are recorded landings the range walk may pass through.
  const recordedCommits = new Set<string>();
  for (const r of records ?? []) {
    if (!((r.step === "merge" || r.step === "intent") && r.ok !== false)) {
      continue;
    }
    if (r.commit) recordedCommits.add(r.commit);
    for (const move of r.refMoves ?? []) {
      if (move.to) recordedCommits.add(move.to);
    }
  }
  return {
    mergeExplains: (commit) => recordedCommits.has(commit),
    explained: (commit) =>
      landingExplains(cwd, from, commit, recordedCommits, writes),
  };
}

/**
 * Integration checkout and ref moves a turn's records do not explain.
 * The shared surfaces are read before the records, so a merge or intent record
 * written as its owner moves the ref is seen and explains that move.
 */
async function goalSurfaceBreaches(
  runtime: KernelRuntime,
  snapshot: ContainmentSnapshot,
): Promise<{ breaches: string[]; records: StepRecord[] }> {
  const checkouts = await repoCheckoutStates(runtime);
  const records = await runtime.store.listRecords();
  const writes = {
    before: checkoutWritesAt(records, snapshot.at),
    now: openCheckoutWrites(
      records,
      new Date().toISOString(),
      runtimeLivenessContext(runtime),
    ),
  };
  const breaches: string[] = [];
  // The merge queue moves each checkout's HEAD and resets it; a move recorded
  // as a merge or the intent turn's commit is the queue's, not the turn's.
  for (const now of checkouts) {
    const start =
      snapshot.checkouts?.find(
        (entry) => path.resolve(entry.path) === path.resolve(now.path),
      ) ??
      (path.resolve(now.path) === path.resolve(runtime.paths.goalCheckout)
        ? {
            repoRoot: now.repoRoot,
            path: now.path,
            state: snapshot.checkout,
            integration: snapshot.integration,
          }
        : undefined);
    if (!start) continue;
    const { mergeExplains, explained } = moveExplanations(
      records,
      start.state.head,
      now.path,
      writes.now,
    );
    const label =
      path.resolve(now.path) === path.resolve(runtime.paths.goalCheckout)
        ? ""
        : `${repositoryId(now.repoRoot)}: `;
    breaches.push(
      ...(await integrationBreaches(
        start,
        now,
        mergeExplains,
        explained,
        writes,
        repoFor(
          runtime,
          runtime.repoPaths.find((entry) => entry.repoRoot === now.repoRoot),
        ).writeLock,
        label,
      )),
    );
  }
  return { breaches, records };
}

export async function containmentViolation(
  runtime: KernelRuntime,
  taskWorktree: string,
  expectedBranch: string,
  snapshot: ContainmentSnapshot,
  opts: ContainmentOptions = {},
): Promise<string | undefined> {
  const breaches = await taskBranchBreaches(
    taskWorktree,
    expectedBranch,
    snapshot,
  );
  breaches.push(
    ...combinedOutsideBreaches(snapshot, runtime.configs.repo.containment),
  );

  const boundary = opts.mode === "boundary";
  const surface = await goalSurfaceBreaches(runtime, snapshot);
  const outside = await outsideBreaches(
    await repoRootStates(runtime),
    snapshot,
    runtime,
  );
  if (boundary) {
    breaches.push(...surface.breaches);
  } else {
    outside.unshift(...surface.breaches);
  }

  await recordOutsideChanges(runtime, taskWorktree, surface.records, outside);
  return breaches.length > 0 ? breaches.join("; ") : undefined;
}
