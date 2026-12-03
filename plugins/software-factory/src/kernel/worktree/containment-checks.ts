/** Containment breaches: integration, store commits, outside writes and task branches. */

import path from "node:path";
import { repositoryId } from "../config/paths.js";
import { git } from "../../core/git/exec.js";
import { hasStoreCommitTrailer } from "../store-backend.js";
import { makeCause } from "../cause.js";
import { stopFilePath } from "../launch-bounds.js";
import type { KernelRuntime, StepRecord } from "../types.js";
import type {
  ContainmentOptions,
  ContainmentSnapshot,
  MoveExplained,
  RepoWorktreeState,
} from "./types.js";
import {
  appendContainmentIncident,
  artifactBreaches,
  artifactState,
  checkoutWritesAt,
  openCheckoutWrites,
  outsideWorktreesState,
  steerTurnWroteDuring,
  summarizePaths,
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
 * The goal artifacts and the integration checkout are shared surfaces a rogue
 * write can damage; sibling task worktrees belong to other live turns and are
 * not attributed here. The main checkout belongs to the operator and is out of
 * scope. Taken before the turn; the settle proves the rest equal.
 */
function stopIgnoreSet(runtime: KernelRuntime): Set<string> | undefined {
  const rel = path
    .relative(runtime.paths.goalDir, stopFilePath(runtime))
    .split(path.sep)
    .join("/");
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  return new Set([rel]);
}

export async function containmentSnapshot(
  runtime: KernelRuntime,
  taskWorktree: string,
  opts: ContainmentOptions = {},
): Promise<ContainmentSnapshot> {
  const boundary = opts.mode === "boundary";
  const at = new Date().toISOString();
  const artifacts = boundary
    ? new Map<string, string>()
    : artifactState(runtime.paths.goalDir, stopIgnoreSet(runtime));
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
    artifacts,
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

/** Goal artifacts the turn wrote outside its worktree. */
function changedArtifactBreaches(
  runtime: KernelRuntime,
  snapshot: ContainmentSnapshot,
  records: StepRecord[] | undefined,
  artifacts: ReadonlyMap<string, string> | undefined,
): string[] {
  if (artifacts === undefined || records === undefined) return [];
  const changed = artifactBreaches(snapshot.artifacts, artifacts, {
    at: snapshot.at,
    declared: runtime.store.declaredWrites(),
    steerActive: steerTurnWroteDuring(
      records,
      snapshot.at,
      new Date().toISOString(),
    ),
  });
  return changed.length === 0
    ? []
    : [
        `goal artifacts changed outside the worktree in ${runtime.paths.goalDir}: ${summarizePaths(changed)}`,
      ];
}

/** Operator moves in the repo root are incidents, not turn breaches. */
async function recordOutsideChanges(
  runtime: KernelRuntime,
  taskWorktree: string,
  records: StepRecord[] | undefined,
  snapshot: ContainmentSnapshot,
): Promise<void> {
  // The operator may commit or edit in a main checkout while a turn runs. The
  // task cannot have made that change and must still merge; record it instead.
  const outside = await outsideBreaches(
    await repoRootStates(runtime),
    snapshot,
    runtime,
  );
  if (outside.length === 0) return;
  await appendContainmentIncident(
    runtime,
    taskWorktree,
    records,
    makeCause("outside-change", outside.join("; ")),
    taskSlugForWorktree(runtime, taskWorktree),
  );
}

/**
 * The predicates that read a checkout move as the queue's, the store's or the
 * intent turn's. An intent record's commit is the kernel landing the repo file
 * the goal note names, so it explains its own head move like a merge does.
 */
function moveExplanations(
  runtime: KernelRuntime,
  records: StepRecord[] | undefined,
  from: string,
  cwd: string,
  writes: ReadonlySet<string>,
): {
  mergeExplains: (commit: string) => boolean;
  explained: MoveExplained;
} {
  const mergeExplains = (commit: string): boolean =>
    records?.some(
      (r) =>
        ((r.step === "merge" && r.ok !== false) || r.step === "intent") &&
        r.commit === commit,
    ) ?? false;
  // A same-repo store landing can stack on a merge or an intent commit, so
  // both are recorded landings the range walk may pass through.
  const recordedCommits = new Set(
    records
      ?.filter(
        (r) =>
          ((r.step === "merge" && r.ok !== false) || r.step === "intent") &&
          r.commit,
      )
      .map((r) => r.commit as string) ?? [],
  );
  return {
    mergeExplains,
    explained: (commit) =>
      landingExplains(cwd, from, commit, recordedCommits, writes),
  };
}

/**
 * The goal checkout and artifact breaches a turn's records do not explain.
 * The shared surfaces are read before the records, so a merge or intent record
 * written as its owner moves the ref is seen and explains that move.
 */
async function goalSurfaceBreaches(
  runtime: KernelRuntime,
  snapshot: ContainmentSnapshot,
  boundary: boolean,
): Promise<{ breaches: string[]; records: StepRecord[] }> {
  const checkouts = await repoCheckoutStates(runtime);
  const artifacts = boundary
    ? undefined
    : artifactState(runtime.paths.goalDir, stopIgnoreSet(runtime));
  const records = await runtime.store.listRecords();
  // A boundary turn holds the merge lock, so no merge can move the checkout
  // while it runs: a move only its own merge or intent record explains is the
  // turn's. Artifacts stay exempt there because the boundary owns them.
  const writes = {
    before: checkoutWritesAt(records, snapshot.at),
    now: openCheckoutWrites(records, new Date().toISOString()),
  };
  const breaches = await changedArtifactBreaches(
    runtime,
    snapshot,
    boundary ? undefined : records,
    artifacts,
  );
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
      runtime,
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
  const surface = await goalSurfaceBreaches(runtime, snapshot, boundary);
  breaches.push(...surface.breaches);

  await recordOutsideChanges(
    runtime,
    taskWorktree,
    boundary ? undefined : surface.records,
    snapshot,
  );
  return breaches.length > 0 ? breaches.join("; ") : undefined;
}
