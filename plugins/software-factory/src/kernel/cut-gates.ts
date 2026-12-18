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
import { git } from "../core/git/exec.js";
import { preexistingRed } from "./baseline-state.js";
import {
  ledgerCheckIdentities,
  ledgerPreexistingKey,
} from "./gate-identity-ledger-identities.js";
import { CUT_GATES_STEP, judgedTree } from "./gate-tree.js";
import { recordGoalGateRun } from "./gate-identity-ledger.js";
import {
  isAdvisoryCheck,
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
  runGates,
} from "./gates.js";
import { markInfraGates } from "./infra-gates.js";
import { finishChecks, finishWithInfraError, startChecks } from "./record.js";
import { fastTierOnly } from "./slow-fast.js";
import type {
  GoalPaths,
  KernelRuntime,
  StepRecord,
  TaskFile,
} from "./types.js";
import {
  addWorktree,
  cutScratchPath,
  cutScratchRoot,
  ensuredHeadTreeTuple,
  removeWorktree,
  repoFor,
  taskTreeTuple,
  taskWorktreesRoot,
  type EnsuredWorktree,
} from "./worktree.js";

const NO_PREEXISTING: ReadonlySet<string> = new Set();

/**
 * The identities a task's cut run already failed on, per test identity when
 * the report named them and per script (gate name) only when it did not —
 * plus the ledger keys the verdict's second stage matches on. Empty when the
 * task has no cut record (option off, or cut before it was enabled).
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
  const inherited = preexistingRed({
    commit: record.base ?? "",
    ok: record.ok !== false,
    checks: record.checks!,
  });
  for (const check of record.checks!) {
    if (
      check.ok ||
      isInfraCheck(check) ||
      isCleanupUnresolved(check) ||
      isAdvisoryCheck(check) ||
      isStaleGateCheck(check) ||
      isIncompleteGateEvidence(check)
    )
      continue;
    for (const identity of ledgerCheckIdentities(check)) {
      inherited.add(ledgerPreexistingKey(identity.gate, identity.fingerprint));
    }
  }
  return inherited;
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

function cutRepoPaths(runtime: KernelRuntime): readonly GoalPaths[] {
  return runtime.repoPaths && runtime.repoPaths.length > 0
    ? runtime.repoPaths
    : [runtime.paths];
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
  fs.rmSync(root, { recursive: true, force: true });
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
      if (dir === root) fs.rmSync(root, { recursive: true, force: true });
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
          });
    markInfraGates(checks);
    const record = await finishChecks(turn, checks, {
      preexisting: NO_PREEXISTING,
      tree: opts.tree,
    });
    // Record the reds once, linked upstream: an already-open entry keeps its
    // owner and only gains a sighting, so a known failure is counted, not
    // filed again while its repair is pending.
    await recordGoalGateRun(runtime.store, checks, {
      source: "baseline",
      ownerId: ensured.startPoint,
      seq: record.seq,
    });
  } catch (err) {
    await finishWithInfraError(turn, err, { tree: opts.tree });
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
 * A tree-less cut record may fall through only when the pristine worktree
 * still carries the current tree, proving that tree is the one the original
 * cut judged; missing provenance cannot recheck the original cut.
 */
async function guardTreelessCutRecord(
  runtime: KernelRuntime,
  task: TaskFile,
  ensured: EnsuredWorktree,
  meta: { iteration: number; round: number },
  existing: StepRecord | undefined,
  currentTree: string,
): Promise<void> {
  if (!existing || existing.tree !== undefined) return;
  const worktreeTree = await taskTreeTuple(runtime, task.slug, ensured.path);
  if (worktreeTree === currentTree) return;
  const err = new Error(
    `cut record for "${task.slug}" has no recorded tree; missing provenance cannot recheck the original cut`,
  );
  const turn = await startChecks(
    runtime.store,
    { iteration: meta.iteration, slug: task.slug, round: meta.round },
    { step: CUT_GATES_STEP },
  );
  await finishWithInfraError(turn, err);
  throw err;
}

/**
 * Ensures the task's cut run exists and is recorded under its slug. A tree
 * another run already judged is reused (`reusedFrom`), never re-run. A stale,
 * incomplete or infra record is re-run in the worktree while it still carries
 * a candidate tree, else the recorded cut tree is materialized in scratch and
 * judged there; pristine cuts are never judged after the task tree moved.
 * No-op when the option is off.
 */
export async function ensureCutBaseline(
  runtime: KernelRuntime,
  task: TaskFile,
  ensured: EnsuredWorktree,
  meta: { iteration: number; round: number },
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
  const recordedTree = existing?.tree;
  const currentTree = await ensuredHeadTreeTuple(runtime, ensured);
  await guardTreelessCutRecord(
    runtime,
    task,
    ensured,
    meta,
    existing,
    currentTree,
  );
  const candidates =
    recordedTree !== undefined ? [recordedTree] : [currentTree];
  for (const candidate of candidates) {
    const judged = judgedTree(records, candidate, NO_PREEXISTING);
    if (judged) {
      await recordReusedCut(runtime, task.slug, meta, candidate, judged);
      return;
    }
  }
  const only = fastTierOnly(runtime).only;
  const taskTree = await taskTreeTuple(runtime, task.slug, ensured.path);
  if (only.size === 0) {
    if (existing !== undefined && recordedTree !== undefined) {
      await recordFreshCut(runtime, task, ensured, meta, {
        tree: recordedTree,
        gateCwd: taskWorktreesRoot(runtime, task.slug),
        only,
      });
    }
    return;
  }
  if (candidates.includes(taskTree)) {
    await recordFreshCut(runtime, task, ensured, meta, {
      tree: taskTree,
      gateCwd: taskWorktreesRoot(runtime, task.slug),
      only,
    });
    return;
  }
  if (existing === undefined || recordedTree === undefined) return;
  const scratch = await materializeCutTree(runtime, task, recordedTree);
  try {
    await recordFreshCut(runtime, task, ensured, meta, {
      tree: recordedTree,
      gateCwd: scratch.root,
      only,
      setupDirs: scratch.dirs,
    });
  } finally {
    await removeCutScratch(runtime, scratch.root, scratch.repos);
  }
}
