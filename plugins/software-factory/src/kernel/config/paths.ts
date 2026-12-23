/** Repository identity, git dirs, artifact resolution and goal paths. */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { z } from "zod";
import { expandHome } from "../../core/env.js";
import { canonicalPath } from "../../core/fs.js";
export { expandHome } from "../../core/env.js";
import type {
  ArtifactBackendConfig,
  ArtifactLocation,
  ConfigBundle,
  GoalPaths,
  GoalRoots,
  LaunchTarget,
  Limits,
} from "../types.js";
import { asLaunchTarget, isMultiRepoBackEnd } from "./load.js";
import { DEFAULT_ARTIFACT_ROOT } from "./repo-schema.js";
import {
  DEFAULT_EPIC_CONSULTS,
  DEFAULT_PARK_AMENDS,
  DEFAULT_RESUME_REPAIR_TURNS,
  type limitsSchema,
} from "./run-schema.js";

function fromRoot(root: string, value: string): string {
  return path.resolve(root, expandHome(value));
}

/**
 * Stable id for one repository. Two repositories configured with the same
 * worktree root must not share a checkout, a lock or a session tree; the
 * basename keeps paths readable, the digest keeps them distinct.
 */
export function repositoryId(repoRoot: string): string {
  const root = canonicalPath(repoRoot);
  const digest = createHash("sha256").update(root).digest("hex").slice(0, 8);
  return `${path.basename(root)}-${digest}`;
}

/** The gitdir a checkout's `.git` file or directory names, when it has one. */
function gitDirOf(dir: string): string | undefined {
  const dotGit = path.join(dir, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  if (stat.isDirectory()) return dotGit;
  let text: string;
  try {
    text = fs.readFileSync(dotGit, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  return match?.[1] ? path.resolve(dir, match[1].trim()) : undefined;
}

/** The repository's common git dir, also when its main checkout is a linked worktree. */
function commonGitDir(repoRoot: string): string | undefined {
  const gitDir = gitDirOf(repoRoot);
  if (!gitDir) return undefined;
  try {
    return path.resolve(
      gitDir,
      fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim(),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return gitDir;
  }
}

/**
 * The checkout a launch created before paths carried a repo id. It keeps
 * resolving when it is a worktree of this repository; another repository that
 * shares the worktree root may have created the same path first.
 */
function legacyCheckout(
  base: string,
  goal: string,
  repoRoot: string,
): string | undefined {
  const candidate = path.join(base, goal);
  const gitDir = gitDirOf(candidate);
  const common = commonGitDir(repoRoot);
  if (!gitDir || !common) return undefined;
  const worktrees = canonicalPath(path.join(common, "worktrees"));
  return canonicalPath(gitDir).startsWith(worktrees + path.sep)
    ? candidate
    : undefined;
}

/** True when `child` is strictly below `parent`; symlinks are not resolved. */
function isWithinParent(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** True when `child` is `parent` or strictly below it; symlinks are not resolved. */
function isAtOrInside(child: string, parent: string): boolean {
  return (
    path.resolve(child) === path.resolve(parent) ||
    isWithinParent(child, parent)
  );
}

/**
 * A local path remote resolves against the repo; a scheme or scp-style remote
 * is passed through for git to handle.
 */
function resolveRemote(repoRoot: string, remote: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote) || /^[^/]+@[^:]+:/.test(remote))
    return remote;
  return path.resolve(repoRoot, expandHome(remote));
}

/**
 * The configured backend resolved to one root. A same-repo store must live
 * inside the repository it is committed to; a separate repository must not sit
 * inside the main checkout, where a stray `git add` would absorb it. For a
 * multi-repo backend, default folder artifacts live under
 * `<worktreeRoot>/artifacts` beside records and sessions so no checkout holds
 * goal state.
 */
function resolveArtifacts(
  configs: ConfigBundle,
  root: string,
  worktreeRoot: string,
): ArtifactLocation {
  const configured: ArtifactBackendConfig = configs.repo.artifacts ?? {
    backend: "folder",
  };
  const multiRepo = isMultiRepoBackEnd(configs.repo.gitBackEnd);
  const fallback =
    configured.backend === "git-repo" ||
    (multiRepo &&
      configured.backend === "folder" &&
      configs.repo.artifactRoot === DEFAULT_ARTIFACT_ROOT)
      ? path.join(worktreeRoot, "artifacts")
      : configs.repo.artifactRoot;
  const location = fromRoot(root, configured.root ?? fallback);
  if (configured.backend === "same-repo" && !isWithinParent(location, root)) {
    throw new Error(
      `artifacts.root "${location}" must be inside the repository for the same-repo backend`,
    );
  }
  if (
    configured.backend === "git-repo" &&
    (location === root || isWithinParent(location, root))
  ) {
    throw new Error(
      `artifacts.root "${location}" must be outside the repository for the git-repo backend`,
    );
  }
  return {
    backend: configured.backend,
    root: location,
    ...(configured.remote
      ? { remote: resolveRemote(root, configured.remote) }
      : {}),
  };
}

export function resolveRoots(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
): GoalRoots {
  const root = asLaunchTarget(targetOrRoot).root;
  const baseRoot = configs.run.worktreeRoot
    ? fromRoot(root, configs.run.worktreeRoot)
    : path.resolve(root, "..", ".factory-worktrees", path.basename(root));
  const worktreeRoot = path.join(baseRoot, repositoryId(root));
  const recordsRoot = configs.run.records.dir
    ? path.join(fromRoot(root, configs.run.records.dir), repositoryId(root))
    : path.join(worktreeRoot, ".records");
  return {
    repoRoot: root,
    worktreeRoot,
    recordsRoot,
    sessionsDir: configs.run.sessions.dir
      ? fromRoot(root, configs.run.sessions.dir)
      : path.join(worktreeRoot, ".sessions"),
  };
}

/** The root every goal directory lives under; `clean` and `stats` list them there. */
export function resolveArtifactRoot(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
): string {
  const roots = resolveRoots(configs, targetOrRoot);
  return resolveArtifacts(configs, roots.repoRoot, roots.worktreeRoot).root;
}

export function resolveGoalPaths(
  configs: ConfigBundle,
  targetOrRoot: LaunchTarget | string,
  goal: string,
): GoalPaths {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(goal)) {
    throw new Error(
      `goal name "${goal}" must be kebab-case (a-z, 0-9, dashes)`,
    );
  }
  const target = asLaunchTarget(targetOrRoot);
  const roots = resolveRoots(configs, target);
  const artifacts = resolveArtifacts(
    configs,
    roots.repoRoot,
    roots.worktreeRoot,
  );
  const recordsDir = path.join(roots.recordsRoot, goal);
  const goalDir = path.join(artifacts.root, goal);
  if (isAtOrInside(roots.recordsRoot, roots.repoRoot)) {
    throw new Error(
      `records.dir "${roots.recordsRoot}" must be outside the ${target.kind === "workspace" ? "workspace" : "repository"}`,
    );
  }
  if (
    isAtOrInside(recordsDir, goalDir) ||
    isAtOrInside(roots.recordsRoot, artifacts.root)
  ) {
    throw new Error(
      `records for goal "${goal}" must stay outside the goal and artifact trees`,
    );
  }
  return {
    ...roots,
    goalDir,
    recordsDir,
    goalCheckout:
      (target.kind === "repo"
        ? legacyCheckout(path.dirname(roots.worktreeRoot), goal, roots.repoRoot)
        : undefined) ?? path.join(roots.worktreeRoot, goal),
    integrationBranch: `factory/${goal}`,
    artifacts,
  };
}

export function resolveStopFile(
  repoRoot: string,
  goalDir: string,
  cliStopFile?: string,
  configStopFile?: string,
): string {
  if (cliStopFile) return path.resolve(expandHome(cliStopFile));
  if (configStopFile) return fromRoot(repoRoot, configStopFile);
  return path.join(goalDir, "STOP");
}

/**
 * Everything `next` and dispatch need from the three layers. The drain limits
 * are carried here, so no caller has to reach back into the config for them.
 */
export function toLimits(configs: ConfigBundle): Limits {
  const runLimits: z.infer<typeof limitsSchema> = configs.run.limits;
  const flows: Limits["flows"] = {};
  for (const [name, flow] of Object.entries(configs.process.flows)) {
    flows[name] = flow;
  }
  return {
    flows,
    iterations: runLimits.iterations,
    epicConsults: runLimits.epicConsults ?? DEFAULT_EPIC_CONSULTS,
    planCheckRounds: runLimits.planCheckRounds,
    resumeRepairTurns:
      runLimits.resumeRepairTurns ?? DEFAULT_RESUME_REPAIR_TURNS,
    parkAmends: runLimits.parkAmends ?? DEFAULT_PARK_AMENDS,
    iterationTurns: runLimits.turns,
    iterationWallMs:
      runLimits.iterationMinutes !== undefined
        ? Math.round(runLimits.iterationMinutes * 60_000)
        : runLimits.wallMinutes
          ? Math.round(runLimits.wallMinutes * 60_000)
          : undefined,
    iterationUsd: runLimits.iterationUsd,
    ...(runLimits.wallMinutes !== undefined
      ? { launchWallMs: Math.round(runLimits.wallMinutes * 60_000) }
      : {}),
    ...(runLimits.usd !== undefined ? { usd: runLimits.usd } : {}),
    ...(runLimits.subscriptionUse !== undefined
      ? { subscriptionUse: runLimits.subscriptionUse }
      : {}),
    ...(runLimits.infraRetrySeconds !== undefined
      ? { infraRetryMs: Math.round(runLimits.infraRetrySeconds * 1000) }
      : {}),
    ...(runLimits.infraWaitSeconds !== undefined
      ? { infraWaitMs: Math.round(runLimits.infraWaitSeconds * 1000) }
      : {}),
    ...(runLimits.turnMinutes !== undefined
      ? { turnMinutes: runLimits.turnMinutes }
      : {}),
    ...(runLimits.timeouts !== undefined
      ? { timeouts: runLimits.timeouts }
      : {}),
    ...(runLimits.iterationMinutes !== undefined
      ? { iterationMinutes: runLimits.iterationMinutes }
      : {}),
    ...(runLimits.steerDebounceSeconds !== undefined
      ? { steerDebounceMs: Math.round(runLimits.steerDebounceSeconds * 1000) }
      : {}),
    ...(runLimits.minTmpFreeBytes !== undefined
      ? { minTmpFreeBytes: runLimits.minTmpFreeBytes }
      : {}),
  };
}
