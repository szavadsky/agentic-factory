/** Containment breaches: integration, store commits, outside writes and task branches. */

import path from "node:path";
import { repositoryId } from "../config/paths.js";
import { git } from "../../core/git/exec.js";
import { AsyncMutex } from "../../core/mutex.js";
import { hasStoreCommitTrailer } from "../store-backend.js";
import { makeCause } from "../cause.js";
import type { KernelRuntime, StepRecord } from "../types.js";
import type {
  ContainmentOptions,
  ContainmentSnapshot,
  MoveExplained,
  RepoWorktreeState,
  SurfaceChanges,
} from "./types.js";
import {
  appendContainmentIncident,
  appendOutsideChangeNote,
  checkoutWritesAt,
  openCheckoutWrites,
  outsideWorktreesState,
  worktreeState,
} from "./containment-state.js";
import { integrationHead, repoFor } from "./checkout.js";
import {
  combinedOutsideBreaches,
  integrationSurfaceChanges,
  outsideSurfaceChanges,
  repoCheckoutStates,
  repoRootStates,
  taskWorktreeRepos,
} from "./containment-repos.js";
import { taskSlugForWorktree, taskWorktreesRoot } from "./names.js";

/**
 * The worktree a turn runs in is the only place it may change (implementer.md).
 * The integration checkouts and main checkouts are shared surfaces: unexplained
 * file writes on them become `outside-change` incidents; unexplained ref moves
 * are noted once and never charged to a turn. Sibling task worktrees belong to
 * other live turns and are not attributed here.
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
  expectedBranch: string | ((start: RepoWorktreeState) => string),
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
    const expected =
      typeof expectedBranch === "function"
        ? expectedBranch(start)
        : expectedBranch;
    if (now === expected) continue;
    breaches.push(
      `HEAD is on "${now || "detached"}", not the task branch "${expected}"${multiple ? ` in ${start.path}` : ""}`,
    );
  }
  return breaches;
}

/** Collapses a failed git command into one line for a recorded cause. */
function gitFailure(
  command: string,
  worktree: string,
  result: { stdout: string; stderr: string },
): string {
  const output = [result.stderr, result.stdout]
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return `git ${command} failed in ${worktree}: ${output || "no output"}`;
}

/**
 * An approved override lands the turn's commits so later steps judge and land
 * the approved tree instead of re-raising the overridden finding. When the task
 * branch has diverged from HEAD the two are merged instead. Returns undefined
 * once the branch has settled; otherwise the git failure text, which the caller
 * records as the cause.
 */
export async function settleApprovedBranch(
  worktree: string,
  taskBranch: string,
): Promise<string | undefined> {
  const head = await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFail: true,
  });
  if (head.code !== 0)
    return gitFailure("rev-parse --abbrev-ref HEAD", worktree, head);
  if (head.stdout.trim() === taskBranch) return undefined;
  const ancestor = await git(
    worktree,
    ["merge-base", "--is-ancestor", taskBranch, "HEAD"],
    { allowFail: true },
  );
  if (ancestor.code === 0) {
    const force = await git(worktree, ["branch", "-f", taskBranch, "HEAD"], {
      allowFail: true,
    });
    if (force.code !== 0)
      return gitFailure(`branch -f ${taskBranch} HEAD`, worktree, force);
    const checkout = await git(worktree, ["checkout", taskBranch], {
      allowFail: true,
    });
    if (checkout.code !== 0)
      return gitFailure(`checkout ${taskBranch}`, worktree, checkout);
    return undefined;
  }
  const sha = await git(worktree, ["rev-parse", "HEAD"], { allowFail: true });
  if (sha.code !== 0) return gitFailure("rev-parse HEAD", worktree, sha);
  const checkout = await git(worktree, ["checkout", taskBranch], {
    allowFail: true,
  });
  if (checkout.code !== 0)
    return gitFailure(`checkout ${taskBranch}`, worktree, checkout);
  const merge = await git(worktree, ["merge", "--no-edit", sha.stdout.trim()], {
    allowFail: true,
  });
  if (merge.code !== 0) {
    await git(worktree, ["merge", "--abort"], { allowFail: true });
    return gitFailure(
      `merge ${sha.stdout.trim()} onto ${taskBranch}`,
      worktree,
      merge,
    );
  }
  return undefined;
}

const outsideNoteLock = new AsyncMutex();

/**
 * Shared-surface file writes a turn cannot have made: one incident record per
 * surface per task, however many turns observe the write.
 */
async function recordOutsideChanges(
  runtime: KernelRuntime,
  taskWorktree: string,
  records: readonly StepRecord[],
  outside: readonly string[],
): Promise<void> {
  if (outside.length === 0) return;
  const slug = taskSlugForWorktree(runtime, taskWorktree);
  await outsideNoteLock.runExclusive(async () => {
    const fresh = await runtime.store.listRecords();
    const noted = new Set<string>();
    for (const record of fresh) {
      if (
        record.step === "containment" &&
        record.slug === slug &&
        record.cause?.kind === "outside-change" &&
        record.cause.detail
      ) {
        noted.add(record.cause.detail);
      }
    }
    for (const detail of outside) {
      if (noted.has(detail)) continue;
      await appendContainmentIncident(
        runtime,
        taskWorktree,
        records,
        makeCause("outside-change", detail),
        slug,
      );
      noted.add(detail);
    }
  });
}

/**
 * Exactly one note per move, deduped by detail across every turn that observed
 * it; the lock makes the check-and-append atomic within the process.
 */
async function recordOutsideChangeNotes(
  runtime: KernelRuntime,
  moves: readonly string[],
): Promise<void> {
  if (moves.length === 0) return;
  await outsideNoteLock.runExclusive(async () => {
    const records = await runtime.store.listRecords();
    const noted = new Set<string>();
    let iteration = 0;
    for (const record of records) {
      iteration = Math.max(iteration, record.iteration ?? 0);
      if (
        record.step === "containment" &&
        record.cause?.kind === "outside-change" &&
        record.cause.detail
      ) {
        noted.add(record.cause.detail);
      }
    }
    for (const detail of moves) {
      if (noted.has(detail)) continue;
      await appendOutsideChangeNote(runtime, detail, iteration);
      noted.add(detail);
    }
  });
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
): Promise<{ signals: string[]; moves: string[]; records: StepRecord[] }> {
  const checkouts = await repoCheckoutStates(runtime);
  const records = await runtime.store.listRecords();
  const writes = {
    before: checkoutWritesAt(records, snapshot.at),
    now: openCheckoutWrites(records, new Date().toISOString()),
  };
  const signals: string[] = [];
  const moves: string[] = [];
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
    const changes = await integrationSurfaceChanges(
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
    );
    signals.push(...changes.signals);
    moves.push(...changes.moves);
  }
  return { signals, moves, records };
}

export async function containmentViolation(
  runtime: KernelRuntime,
  taskWorktree: string,
  expectedBranch: string | ((start: RepoWorktreeState) => string),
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
  // With a sandbox the agent cannot write the main checkout, so its check is skipped.
  const outside: SurfaceChanges = runtime.configs.run.sandbox
    ? { signals: [], moves: [] }
    : await outsideSurfaceChanges(
        await repoRootStates(runtime),
        snapshot,
        runtime,
      );
  if (boundary) {
    breaches.push(...surface.signals);
  }
  const incidentSignals = boundary
    ? outside.signals
    : [...surface.signals, ...outside.signals];

  await recordOutsideChanges(
    runtime,
    taskWorktree,
    surface.records,
    incidentSignals,
  );
  await recordOutsideChangeNotes(runtime, [...surface.moves, ...outside.moves]);
  return breaches.length > 0 ? breaches.join("; ") : undefined;
}
