/** The baseline's kept scratch worktree and the reuse of another run's verdict. */

import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../core/checks/types.js";
import { git } from "../core/git/exec.js";
import type { BaselineResult } from "./baseline-types.js";
import { resolveGoalPaths } from "./config.js";
import { isAdvisoryCheck } from "./gates.js";
import type { ArtifactStore, ConfigBundle, StepRecord } from "./types.js";

/**
 * The baseline scratch is kept beside the goal checkout, like the merge
 * scratch: reset in place between runs, its setup survives while the lockfile
 * does, and no gate that sweeps the ambient tmp prefix can delete the worktree
 * it runs in.
 */
export function baselineScratchPath(
  configs: ConfigBundle,
  repoRoot: string,
  goalDir: string,
  goalCheckout?: string,
): string {
  const goal = path.basename(goalDir);
  const checkout =
    goalCheckout ?? resolveGoalPaths(configs, repoRoot, goal).goalCheckout;
  return path.join(path.dirname(checkout), `${goal}-baseline`);
}

/** The tree a commit names: the baseline's judged-result key. */
export async function commitTree(
  repoRoot: string,
  commit: string,
): Promise<string> {
  return (await git(repoRoot, ["rev-parse", `${commit}^{tree}`])).stdout.trim();
}

/** Resets the kept baseline worktree at `commit`, rebuilding it when it is unusable. */
export async function resetBaselineWorktree(
  root: string,
  dir: string,
  commit: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (fs.existsSync(dir)) {
    const reset = await git(dir, ["reset", "--hard", commit], {
      allowFail: true,
    });
    if (reset.code === 0) return { ok: true };
    await git(root, ["worktree", "remove", "--force", dir], {
      allowFail: true,
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // The directory may be missing while its registration remains (external
  // delete, or the fs.rm fallback above orphaning it); prune clears the stale
  // entry before the add refuses it as already registered.
  await git(root, ["worktree", "prune"], { allowFail: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const added = await git(root, ["worktree", "add", "--detach", dir, commit], {
    allowFail: true,
  });
  return added.code === 0
    ? { ok: true }
    : { ok: false, error: added.stderr.trim() };
}

/** Records a base whose tree another run already judged, without running gates. */
export async function recordJudgedBase(
  store: ArtifactStore,
  target: string,
  tree: string,
  judged: StepRecord,
  checks: CheckResult[],
  repo?: string,
): Promise<BaselineResult> {
  const ok = checks.every((check) => check.ok || isAdvisoryCheck(check));
  await store.appendRecord(
    {
      iteration: 0,
      step: "baseline",
      round: 1,
      actor: "script",
      base: target,
      ...(repo === undefined ? {} : { repo }),
      startedAt: new Date().toISOString(),
    },
    { ok, checks, wallMs: 0, tree, reusedFrom: judged.seq },
  );
  return {
    commit: target,
    ok,
    checks,
    fresh: false,
    ...(repo === undefined ? {} : { repo }),
  };
}
