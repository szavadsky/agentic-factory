/** Landing journal: ref state, staleness checks and compare-and-swap rollback. */

import path from "node:path";
import fs from "node:fs";
import { git } from "../../core/git/exec.js";
import type { GoalPaths, KernelRuntime, RefMovePlan } from "../types.js";
import { IntegrationMovedError, refMoveAndSync } from "./merge.js";
import type { MergePlan, RollbackResult } from "./types.js";

export function repoPathsOf(runtime: KernelRuntime): readonly GoalPaths[] {
  return runtime.repoPaths.length > 0 ? runtime.repoPaths : [runtime.paths];
}

/** The repo's goal paths for a journaled ref move, when known. */
export function findPathsForMove(
  runtime: KernelRuntime,
  move: RefMovePlan,
): GoalPaths | undefined {
  return repoPathsOf(runtime).find(
    (paths) => path.resolve(paths.repoRoot) === path.resolve(move.repoRoot),
  );
}

/** One ref's current value against its journaled from/to pair. */
export async function refState(
  runtime: KernelRuntime,
  move: RefMovePlan,
): Promise<"from" | "to" | "outside"> {
  const paths = findPathsForMove(runtime, move);
  if (paths === undefined) return "outside";
  const current = await git(
    paths.repoRoot,
    ["rev-parse", "--verify", "--quiet", move.ref],
    { allowFail: true },
  );
  const actual = current.stdout.trim();
  if (actual === move.to) return "to";
  if (actual === move.from) return "from";
  return "outside";
}

/**
 * True when any planned ref move's `from` is no longer the integration ref's
 * current value (another landing published during preparation) or a planned
 * squash scratch tree no longer exists; the caller re-prepares on the new
 * head instead of publishing.
 */
export async function mergePlanStale(
  runtime: KernelRuntime,
  landing: MergePlan,
): Promise<boolean> {
  for (const move of landing.refMoves) {
    if ((await refState(runtime, move)) !== "from") return true;
  }
  return landing.squashes.some((squash) => !fs.existsSync(squash.scratch));
}

/** Moves every landed ref back to its journaled from value, compare-and-swap,
 * re-syncing the checkout under the same lock. */
export async function rollbackRefMoves(
  runtime: KernelRuntime,
  moves: readonly RefMovePlan[],
): Promise<RollbackResult> {
  const result: RollbackResult = { rolledBack: [], conflicts: [] };
  for (const move of moves) {
    const state = await refState(runtime, move);
    if (state === "from") continue;
    if (state === "outside") {
      result.conflicts.push(move);
      continue;
    }
    const paths = findPathsForMove(runtime, move);
    if (paths === undefined) {
      result.conflicts.push(move);
      continue;
    }
    try {
      await refMoveAndSync(runtime, move.from, move.to, paths);
      result.rolledBack.push(move);
    } catch (err) {
      if (!(err instanceof IntegrationMovedError)) throw err;
      result.conflicts.push(move);
    }
  }
  return result;
}
