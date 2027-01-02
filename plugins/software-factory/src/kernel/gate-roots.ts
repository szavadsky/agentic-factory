/**
 * The checkout roots a gate command runs against: the tree under test and the
 * checkout that carries the artifact tree.
 *
 * Shared by the package-only export wrapper (`scripts/gates.ts`) and the direct
 * `schema-validation` script, so both validate the tree's repo/run config and
 * the real artifact checkout the same way.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { git } from "../core/git/exec.js";

/** True for an existing directory; also the shell's `[ -d ]` test. */
export function isExistingDir(target: string): boolean {
  return fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** The worktree on `base`, by its exact `branch refs/heads/<base>` line. */
function worktreeForBranch(
  porcelain: string,
  base: string,
): string | undefined {
  const want = `branch refs/heads/${base}`;
  let current: string | undefined;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    else if (line === want) return current;
  }
  return undefined;
}

/**
 * The checkout carrying the artifact tree. Task worktrees and merge scratch
 * checkouts gitignore `.factory/artifacts`, so the base-branch worktree is the
 * schema gate's artifact tree.
 */
async function artifactCheckout(cwd: string): Promise<string | undefined> {
  let config: string;
  try {
    config = fs.readFileSync(path.join(cwd, ".factory/repo.yaml"), "utf8");
  } catch {
    // No repo config here: a package-only export or an outside fixture.
    return undefined;
  }
  const baseLine = /^baseBranch:.*$/m.exec(config)?.[0];
  if (!baseLine) return undefined;
  const base = baseLine
    .replace(/^baseBranch:[ \t]*/, "")
    .replace(/["'\s]/g, "");
  if (!base) return undefined;
  const listed = await git(cwd, ["worktree", "list", "--porcelain"], {
    allowFail: true,
  });
  if (listed.code !== 0) return undefined;
  const worktree = worktreeForBranch(listed.stdout, base);
  if (!worktree) return undefined;
  return isExistingDir(path.join(worktree, ".factory/artifacts"))
    ? worktree
    : undefined;
}

/**
 * The tree under test: `FACTORY_TREE_ROOT` when a caller exported one, else
 * the git toplevel of `cwd`, else `cwd`.
 */
export function gateTreeRoot(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.FACTORY_TREE_ROOT;
  if (configured) return configured;
  const toplevel = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    windowsHide: true,
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const found = toplevel.status === 0 ? toplevel.stdout.trim() : "";
  return found || cwd;
}

/**
 * The checkout carrying the artifact tree: `FACTORY_REPO_ROOT` when a caller
 * exported one, `cwd` when it carries `.factory/artifacts`, the base-branch
 * worktree when that carries the artifact tree, else `cwd`.
 */
export async function gateArtifactRoot(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const configured = env.FACTORY_REPO_ROOT;
  if (configured) return configured;
  if (isExistingDir(path.join(cwd, ".factory/artifacts"))) return cwd;
  return (await artifactCheckout(cwd)) ?? cwd;
}
