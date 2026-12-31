/**
 * Cut-time gate baseline: with `gateBaseline` on, the fast gates run once on
 * the tree a task is cut from, keyed by that tree (the combined per-repo tree
 * tuple in a multi-repo project). Failures red at cut are already-failing for
 * that task: bypassed in its verdict, recorded once in the gate ledger linked
 * upstream. Two tasks cut from one goal head share the one judged run.
 */

import fs from "node:fs";
import path from "node:path";
import { ensureWorktreeSetup } from "../core/checks/setup.js";
import type { CheckResult } from "../core/checks/types.js";
import { removeTreeSync } from "../core/fs-retry.js";
import { git } from "../core/git/exec.js";
import { preexistingRed } from "./baseline-state.js";
import { makeCause } from "./cause.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import { recordGoalGateRun } from "./gate-identity-ledger.js";
import { CUT_GATES_STEP, judgedTree } from "./gate-tree.js";
import { runGates } from "./gates.js";
import { markInfraGates } from "./infra-gates.js";
import { finishChecks, finishWithInfraError, startChecks } from "./record.js";
import { fastTierOnly } from "./slow-fast.js";
import type {
  Cause,
  GoalPaths,
  KernelRuntime,
  StepRecord,
  TaskFile,
} from "./types.js";
import {
  addWorktree,
  cutScratchPath,
  cutScratchRoot,
  type EnsuredWorktree,
  ensuredHeadTreeTuple,
  removeWorktree,
  repoFor,
  taskTreeTuple,
  taskWorktreesRoot,
} from "./worktree.js";
import {
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
} from "./gate-predicates.js";

const NO_PREEXISTING: ReadonlySet<string> = new Set();

/**
 * The identities a task's cut run already failed on, per test identity when
 * the report named them and per script (gate name) only when it did not.
 * `preexistingRed` carries both the raw identities and the ledger-normalised
 * keys the verdict's second stage matches on. Empty when the task has no cut
 * record (option off, or cut before it was enabled).
 */
export function cutPreexisting(
  records: readonly StepRecord[],
  slug: string,
): Set<string> {
  const record = [...records]
    .filter(
      (r) =>
        r.step === CUT_GATES_STEP &&
        r.slug === slug &&
        r.actor === "script" &&
        r.endedAt &&
        r.checks,
    )
    .sort((a, b) => b.seq - a.seq)[0];
  if (!record) return new Set();
  return preexistingRed({
    commit: record.base ?? "",
    ok: record.ok !== false,
    checks: record.checks!,
  });
}

/** `baseSet` widened with the task's cut-run identities. */
export function withCutPreexisting(
  records: readonly StepRecord[],
  slug: string,
  baseSet: ReadonlySet<string>,
): Set<string> {
  const cut = cutPreexisting(records, slug);
  return cut.size === 0 ? new Set(baseSet) : new Set([...baseSet, ...cut]);
}

async function recordReusedCut(
  runtime: KernelRuntime,
  slug: string,
  meta: { iteration: number; round: number },
  tree: string,
  judged: { record: StepRecord; checks: CheckResult[] },
): Promise<void> {
  const turn = await startChecks(
    runtime.store,
    { iteration: meta.iteration, slug, round: meta.round },
    { step: CUT_GATES_STEP },
  );
  await finishChecks(turn, judged.checks, {
    preexisting: NO_PREEXISTING,
    tree,
    reusedFrom: judged.record,
  });
}

async function recordNoBaselineCut(
  runtime: KernelRuntime,
  slug: string,
  meta: { iteration: number; round: number },
  cause: Cause,
): Promise<void> {
  const turn = await startChecks(
    runtime.store,
    { iteration: meta.iteration, slug, round: meta.round },
    { step: CUT_GATES_STEP },
  );
  await finishChecks(turn, [], {
    preexisting: NO_PREEXISTING,
    cause,
  });
}

function cutRepoPaths(runtime: KernelRuntime): readonly GoalPaths[] {
  return runtime.repoPaths && runtime.repoPaths.length > 0
    ? runtime.repoPaths
    : [runtime.paths];
}

function cutRepos(
  runtime: KernelRuntime,
  ensured: EnsuredWorktree,
): { repoRoot: string; branch: string; startPoint: string }[] {
  if (!ensured.repos || ensured.repos.length === 0) {
    return [
      {
        repoRoot: runtime.paths.repoRoot,
        branch: ensured.branch,
        startPoint: ensured.startPoint,
      },
    ];
  }
  return ensured.repos.map((entry) => ({
    repoRoot: entry.repoRoot,
    branch: entry.branch,
    startPoint: entry.startPoint,
  }));
}

async function refTreeShaOrUndefined(
  repoRoot: string,
  ref: string,
): Promise<string | undefined> {
  if (!ref) return undefined;
  const res = await git(repoRoot, ["rev-parse", `${ref}^{tree}`], {
    allowFail: true,
  });
  const tree = res.stdout.trim();
  return res.code === 0 && tree && !/\s/.test(tree) ? tree : undefined;
}

async function tryEnsuredHeadTreeTuple(
  runtime: KernelRuntime,
  ensured: EnsuredWorktree,
): Promise<string | undefined> {
  const trees: string[] = [];
  for (const repo of cutRepos(runtime, ensured)) {
    const tree = await refTreeShaOrUndefined(repo.repoRoot, repo.startPoint);
    if (tree === undefined) return undefined;
    trees.push(tree);
  }
  return trees.join(":");
}

async function resolveCutTreeTuple(
  runtime: KernelRuntime,
  ensured: EnsuredWorktree,
): Promise<{ tree: string; commits: string } | undefined> {
  const trees: string[] = [];
  const commits: string[] = [];
  for (const repo of cutRepos(runtime, ensured)) {
    if (!repo.branch || !repo.startPoint) return undefined;
    const mb = await git(
      repo.repoRoot,
      ["merge-base", repo.branch, repo.startPoint],
      { allowFail: true },
    );
    const commit = mb.stdout.trim();
    if (mb.code !== 0 || !commit || /\s/.test(commit)) return undefined;
    const tree = await refTreeShaOrUndefined(repo.repoRoot, commit);
    if (tree === undefined) return undefined;
    commits.push(commit);
    trees.push(tree);
  }
  return { tree: trees.join(":"), commits: commits.join(":") };
}

interface CutScratch {
  root: string;
  dirs: string[];
  repos: { paths: GoalPaths; dir: string }[];
}

async function removeCutScratch(
  runtime: KernelRuntime,
  root: string,
  repos: readonly { paths: GoalPaths; dir: string }[],
): Promise<void> {
  for (const entry of repos) {
    await removeWorktree(
      repoFor(runtime, entry.paths),
      entry.paths.repoRoot,
      entry.dir,
    );
  }
  removeTreeSync(root);
}

/**
 * Checks out the recorded per-repo tree tuple in detached scratch worktrees,
 * one per repo. A temporary commit carries the tree so each worktree opens
 * clean with that exact content even after the task branch moved past it.
 */
async function materializeCutTree(
  runtime: KernelRuntime,
  task: TaskFile,
  treeTuple: string,
): Promise<CutScratch> {
  const repoPaths = cutRepoPaths(runtime);
  const trees = treeTuple.split(":");
  if (trees.length !== repoPaths.length) {
    throw new Error(
      `recorded cut tree ${treeTuple} names ${trees.length} repo(s), expected ${repoPaths.length}`,
    );
  }
  const base = cutScratchRoot(runtime);
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, `${task.slug}-`));
  const created: { paths: GoalPaths; dir: string }[] = [];
  try {
    for (const [index, paths] of repoPaths.entries()) {
      const tree = trees[index]!;
      const commit = (
        await git(paths.repoRoot, [
          "commit-tree",
          tree,
          "-m",
          `factory cut recheck ${tree}`,
        ])
      ).stdout.trim();
      const dir = cutScratchPath(runtime, paths, root);
      if (dir === root) removeTreeSync(root);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const repo = repoFor(runtime, paths);
      await repo.writeLock.runExclusive(() =>
        addWorktree(paths.repoRoot, dir, { detach: commit }, { quiet: true }),
      );
      created.push({ paths, dir });
    }
  } catch (err) {
    await removeCutScratch(runtime, root, created);
    throw err;
  }
  return {
    root,
    dirs: created.map((entry) => entry.dir),
    repos: created,
  };
}

async function recordFreshCut(
  runtime: KernelRuntime,
  task: TaskFile,
  ensured: EnsuredWorktree,
  meta: { iteration: number; round: number },
  opts: {
    tree: string;
    gateCwd: string;
    only: ReadonlySet<string>;
    setupDirs?: readonly string[];
    cause?: Cause;
    leasePriority?: number;
  },
): Promise<void> {
  const turn = await startChecks(
    runtime.store,
    { iteration: meta.iteration, slug: task.slug, round: meta.round },
    { step: CUT_GATES_STEP },
  );
  try {
    for (const dir of opts.setupDirs ?? []) {
      const setup = await ensureWorktreeSetup({
        commands: runtime.configs.repo.setup,
        cwd: dir,
      });
      if (setup && !setup.ok) {
        throw new Error(
          `cut recheck setup failed: ${setup.error ?? "setup failed"}`,
        );
      }
    }
    const checks =
      opts.only.size === 0
        ? []
        : await runGates(runtime, opts.gateCwd, {
            only: opts.only,
            owner: task.slug,
            leasePriority: opts.leasePriority,
          });
    markInfraGates(checks);
    const record = await finishChecks(turn, checks, {
      preexisting: NO_PREEXISTING,
      tree: opts.tree,
      ...(opts.cause ? { cause: opts.cause } : {}),
    });
    // Record the reds once, linked upstream: an already-open entry keeps its
    // owner and only gains a sighting, so a known failure is counted, not
    // filed again while its repair is pending.
    await recordGoalGateRun(runtime.store, checks, {
      source: "baseline",
      ownerId: ensured.startPoint,
      seq: record.seq,
      gateCatalog: devCicdGateCatalog(runtime),
    });
  } catch (err) {
    // Do not stamp a healed tree on an infra failure: `finishWithInfraError`
    // replaces `cause` with the infra error, so keeping `tree` unset makes the
    // retry re-heal with its missing-provenance note.
    await finishWithInfraError(
      turn,
      err,
      opts.cause ? {} : { tree: opts.tree },
    );
    throw err;
  }
}

/**
 * Whether a cut record's evidence is stale, incomplete or infra-tainted and
 * must be rechecked: reusing it would either skew identity, force every fix
 * round to re-adjudicate, or leave a host stop as final cut evidence.
 */
function cutNeedsRecheck(record: StepRecord | undefined): boolean {
  return (
    record?.stop?.kind === "infra" ||
    (record?.checks ?? []).some(
      (check) =>
        isInfraCheck(check) ||
        isCleanupUnresolved(check) ||
        isStaleGateCheck(check) ||
        isIncompleteGateEvidence(check),
    )
  );
}

/**
 * Heals a tree-less cut record instead of blocking the task: judges a fresh
 * cut on the pristine worktree tree or the commit the branch was cut from
 * (via merge-base), or records a no-baseline note when that commit cannot be
 * resolved. Missing provenance is always recorded as a `note` cause.
 */
async function resolveTreelessCut(
  runtime: KernelRuntime,
  task: TaskFile,
  ensured: EnsuredWorktree,
  meta: { iteration: number; round: number },
  existing: StepRecord,
): Promise<{ tree: string; cause: Cause } | undefined> {
  const worktreeTree = await taskTreeTuple(runtime, task.slug, ensured.path);
  const currentTree = await tryEnsuredHeadTreeTuple(runtime, ensured);
  if (currentTree !== undefined && worktreeTree === currentTree) {
    return {
      tree: currentTree,
      cause: makeCause(
        "note",
        `cut record #${existing.seq} for "${task.slug}" had no recorded tree; judged fresh cut on pristine worktree tree ${currentTree}`,
      ),
    };
  }
  const resolved = await resolveCutTreeTuple(runtime, ensured);
  if (resolved !== undefined) {
    return {
      tree: resolved.tree,
      cause: makeCause(
        "note",
        `cut record #${existing.seq} for "${task.slug}" had no recorded tree; judged fresh cut on branch cut commit ${resolved.commits}`,
      ),
    };
  }
  await recordNoBaselineCut(
    runtime,
    task.slug,
    meta,
    makeCause(
      "note",
      `cut record #${existing.seq} for "${task.slug}" had no recorded tree and its branch cut commit could not be resolved; proceeding without a baseline`,
    ),
  );
  return undefined;
}

async function resolveCutCandidate(
  runtime: KernelRuntime,
  task: TaskFile,
  ensured: EnsuredWorktree,
  meta: { iteration: number; round: number },
  existing: StepRecord | undefined,
): Promise<{ tree: string; cause?: Cause } | undefined> {
  if (existing && existing.tree === undefined) {
    return resolveTreelessCut(runtime, task, ensured, meta, existing);
  }
  const tree =
    existing?.tree !== undefined
      ? existing.tree
      : await ensuredHeadTreeTuple(runtime, ensured);
  return {
    tree,
    ...(existing?.cause?.kind === "note" ? { cause: existing.cause } : {}),
  };
}

/**
 * Ensures the task's cut run exists and is recorded under its slug. A tree
 * another run already judged is reused (`reusedFrom`), never re-run. A stale,
 * incomplete or infra record is re-run in the worktree while it still carries
 * a candidate tree, else the cut tree is materialized in scratch and judged
 * there; tree-less records heal with a note on the branch cut commit or
 * proceed without a baseline when that commit cannot be resolved.
 * No-op when the option is off.
 */
export async function ensureCutBaseline(
  runtime: KernelRuntime,
  task: TaskFile,
  ensured: EnsuredWorktree,
  meta: { iteration: number; round: number },
  leasePriority?: number,
): Promise<void> {
  if (runtime.configs.repo.gateBaseline !== true || task.nogit) return;
  const records = await runtime.store.listRecords();
  const existing = records
    .filter(
      (r) =>
        r.step === CUT_GATES_STEP &&
        r.slug === task.slug &&
        r.actor === "script" &&
        r.endedAt,
    )
    .sort((a, b) => b.seq - a.seq)[0];
  if (existing && !cutNeedsRecheck(existing)) return;
  // The recorded tree is the only provenance a recheck may judge, even after
  // the task branch or goal head has moved past it; the current head is a
  // candidate only for a first cut (no recorded tree).
  const candidate = await resolveCutCandidate(
    runtime,
    task,
    ensured,
    meta,
    existing,
  );
  if (!candidate) return;
  const causeOpt = candidate.cause ? { cause: candidate.cause } : {};
  if (!candidate.cause) {
    const judged = judgedTree(records, candidate.tree, NO_PREEXISTING);
    if (judged) {
      await recordReusedCut(runtime, task.slug, meta, candidate.tree, judged);
      return;
    }
  }
  const only = fastTierOnly(runtime).only;
  const taskTree = await taskTreeTuple(runtime, task.slug, ensured.path);
  if (only.size === 0 || candidate.tree === taskTree) {
    if (only.size === 0 && existing === undefined) return;
    await recordFreshCut(runtime, task, ensured, meta, {
      tree: candidate.tree,
      gateCwd: taskWorktreesRoot(runtime, task.slug),
      only,
      leasePriority,
      ...causeOpt,
    });
    return;
  }
  if (existing === undefined) return;
  const scratch = await materializeCutTree(runtime, task, candidate.tree);
  try {
    await recordFreshCut(runtime, task, ensured, meta, {
      tree: candidate.tree,
      gateCwd: scratch.root,
      only,
      setupDirs: scratch.dirs,
      leasePriority,
      ...causeOpt,
    });
  } finally {
    await removeCutScratch(runtime, scratch.root, scratch.repos);
  }
}
