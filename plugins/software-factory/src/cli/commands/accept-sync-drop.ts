/** `factory accept-sync-drop`: record an operator acceptance for a dropped sync change. */

import { logger } from "../../core/logger.js";
import type { ParsedArgs } from "../dispatch/types.js";
import fs from "node:fs";
import path from "node:path";
import { git } from "../../core/git/exec.js";
import {
  loadConfigs,
  resolveGoalRepos,
  resolveLaunchTarget,
} from "../../kernel/config.js";
import { createArtifactStore } from "../../kernel/store-backend.js";
import { recordAcceptedSyncDrop } from "../../kernel/sync-drop-acceptance.js";
import type { StepRecord } from "../../kernel/types.js";
import type { AcceptSyncDropOptions } from "./types.js";

async function resolveMergeCommit(
  repoRoot: string,
  rev: string,
): Promise<string> {
  const trimmed = rev.trim();
  if (!trimmed) throw new Error("--merge requires a commit hash");
  const resolved = await git(
    repoRoot,
    ["rev-parse", "--verify", `${trimmed}^{commit}`],
    {
      allowFail: true,
    },
  );
  if (resolved.code !== 0) {
    throw new Error(
      `--merge "${trimmed}" did not resolve to a commit in ${repoRoot}`,
    );
  }
  const sha = resolved.stdout.trim();
  const parents = await git(
    repoRoot,
    ["rev-list", "--parents", "-n", "1", sha],
    {
      allowFail: true,
    },
  );
  const tokens = parents.stdout.trim().split(/\s+/).filter(Boolean);
  if (parents.code !== 0 || tokens.length < 3) {
    throw new Error(
      `--merge "${sha}" is not a merge commit (expected at least two parents)`,
    );
  }
  return sha;
}

/** Validates the target task, merge commit and reason, then appends a `sync-drop-accepted` record. */
export async function acceptSyncDropGoal(
  opts: AcceptSyncDropOptions,
): Promise<StepRecord> {
  const target = resolveLaunchTarget(opts.repo);
  const configs = loadConfigs(target, { runConfigPath: opts.runConfig });
  const { paths: goalPaths, repoPaths } = resolveGoalRepos(
    configs,
    target,
    opts.goal,
  );
  if (!fs.existsSync(goalPaths.goalDir)) {
    throw new Error(
      `goal "${opts.goal}" has no directory at ${goalPaths.goalDir}`,
    );
  }
  const store = createArtifactStore(goalPaths, configs.process.taskTypes);
  const tasks = await store.listTasks();
  if (!tasks.some((t) => t.slug === opts.task)) {
    throw new Error(`unknown task "${opts.task}" in goal "${opts.goal}"`);
  }
  const repoName = opts.repoName?.trim() || undefined;
  const multiRepo = repoPaths.length > 1;
  let targetRepo = repoPaths[0];
  if (repoName !== undefined) {
    targetRepo = repoPaths.find(
      (entry) => path.basename(entry.repoRoot) === repoName,
    );
    if (targetRepo === undefined) {
      throw new Error(`unknown repo "${repoName}" in goal "${opts.goal}"`);
    }
  } else if (multiRepo) {
    throw new Error(
      `goal "${opts.goal}" has multiple repos; specify --repo-name <name>`,
    );
  }
  if (targetRepo === undefined) {
    throw new Error(`goal "${opts.goal}" has no repositories`);
  }
  const merge = await resolveMergeCommit(targetRepo.repoRoot, opts.merge);
  const records = await store.listRecords();
  const iteration = records.reduce((max, r) => Math.max(max, r.iteration), 0);
  return recordAcceptedSyncDrop(store, {
    iteration,
    slug: opts.task,
    merge,
    paths: opts.paths,
    reason: opts.reason,
    ...(multiRepo ? { repo: path.basename(targetRepo.repoRoot) } : {}),
  });
}

/** CLI handler for `factory accept-sync-drop`. */
export async function acceptSyncDropCommand(
  parsed: ParsedArgs,
): Promise<number> {
  if (!parsed.goal) throw new Error("accept-sync-drop requires --goal <name>");
  if (!parsed.task) throw new Error("accept-sync-drop requires --task <slug>");
  if (!parsed.merge)
    throw new Error("accept-sync-drop requires --merge <commit>");
  if (!parsed.reason)
    throw new Error("accept-sync-drop requires --reason <text>");
  const paths = [
    ...(parsed.file !== undefined ? [parsed.file] : []),
    ...(parsed.extra ?? []),
  ];
  if (paths.length === 0) {
    throw new Error("accept-sync-drop requires at least one <path>");
  }
  const record = await acceptSyncDropGoal({
    repo: parsed.repo,
    goal: parsed.goal,
    task: parsed.task,
    merge: parsed.merge,
    paths,
    reason: parsed.reason,
    repoName: parsed.repoName,
    runConfig: parsed.runConfig,
  });
  logger.info(
    `accepted sync drop for ${record.slug} at ${record.commit?.slice(0, 10) ?? parsed.merge} (${paths.join(", ")})`,
  );
  return 0;
}
