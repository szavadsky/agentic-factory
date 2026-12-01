/** The per-goal grove home and the `gw` process and list plumbing. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify as stringifyToml } from "smol-toml";
import { z } from "zod";
import { runProcess } from "../../core/proc.js";
import type { ProcessResult } from "../../core/types.js";
import type { GoalPaths, TaskTreeContext } from "../types.js";
import { goalName, goalWorktreeRoot } from "../worktree/names.js";
import type { GroveLayout, ListedWorkspace } from "./grove-types.js";

const listedWorktreeSchema = z
  .object({
    repo_name: z.string().min(1),
    source_repo: z.string().min(1),
    worktree_path: z.string().min(1),
    branch: z.string().min(1),
  })
  .loose();

const listedWorkspaceSchema = z
  .object({
    name: z.string().min(1),
    path: z.string().min(1),
    branch: z.string().min(1),
    repos: z.array(listedWorktreeSchema),
  })
  .loose();

export function primaryGoalPaths(ctx: TaskTreeContext): GoalPaths {
  return ctx.repoPaths[0]!;
}

/** The per-goal grove home under the project's runtime state, outside the checkout. */
function groveHome(ctx: TaskTreeContext): string {
  const paths = primaryGoalPaths(ctx);
  return path.join(
    paths.worktreeRoot,
    ".factory-runtime",
    "grove",
    path.basename(paths.goalDir),
  );
}

/** The directory holding every task workspace: the kernel's combined-tree parent. */
function workspaceDir(ctx: TaskTreeContext): string {
  const paths = primaryGoalPaths(ctx);
  return path.join(goalWorktreeRoot({ paths }), `${goalName({ paths })}-tasks`);
}

function writeIfChanged(file: string, text: string): void {
  try {
    if (fs.readFileSync(file, "utf8") === text) return;
  } catch {
    // Absent or unreadable: the write below replaces it.
  }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * Renders the committed layout with absolute `repo_dirs` and the kernel's
 * workspace dir into `$HOME/.grove/config.toml`, so grove's machine-global
 * state stays inside this project's goal.
 */
export function writeGroveConfig(
  ctx: TaskTreeContext,
  layout: GroveLayout,
): string {
  const home = groveHome(ctx);
  const groveDir = path.join(home, ".grove");
  fs.mkdirSync(groveDir, { recursive: true });
  writeIfChanged(
    path.join(groveDir, "config.toml"),
    stringifyToml({
      ...layout.raw,
      repo_dirs: [...layout.repoDirs],
      workspace_dir: workspaceDir(ctx),
    }),
  );
  return home;
}

/** The user's real global git config, so the HOME override keeps identity and credentials. */
function realGitConfigGlobal(): string | undefined {
  const explicit = process.env.GIT_CONFIG_GLOBAL;
  if (explicit) return explicit;
  const home = os.homedir();
  const candidates = [
    path.join(home, ".gitconfig"),
    path.join(
      process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"),
      "git",
      "config",
    ),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function groveEnv(home: string): Record<string, string> {
  const globalConfig = realGitConfigGlobal();
  return {
    HOME: home,
    GIT_TERMINAL_PROMPT: "0",
    ...(globalConfig ? { GIT_CONFIG_GLOBAL: globalConfig } : {}),
  };
}

function gwFailure(args: readonly string[], result: ProcessResult): Error {
  const output = (result.stderr.trim() || result.stdout.trim()).split("\n")[0];
  return new Error(
    `gw ${args.join(" ")} failed (${result.code ?? "timeout"}): ${output || "no output"}`,
  );
}

/** Runs `gw` in this goal's home and fails with its own diagnosis. */
export async function runGw(
  home: string,
  args: readonly string[],
  opts: { stdin?: string; timeoutSec?: number } = {},
): Promise<ProcessResult> {
  const result = await runProcess({
    cmd: ["gw", ...args],
    cwd: home,
    env: groveEnv(home),
    timeoutSec: opts.timeoutSec ?? 120,
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
  });
  if (result.code !== 0) throw gwFailure(args, result);
  return result;
}

/** Every workspace the goal's grove state holds, from `list -o json`. */
export async function listWorkspaces(home: string): Promise<ListedWorkspace[]> {
  const result = await runGw(home, ["list", "-o", "json"], {
    timeoutSec: 60,
  });
  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout);
  } catch (err) {
    throw new Error(
      `gw list -o json returned invalid JSON: ${(err as Error).message}`,
    );
  }
  const parsed = z.array(listedWorkspaceSchema).safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `gw list -o json returned an unexpected shape: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data.map((workspace) => ({
    name: workspace.name,
    path: workspace.path,
    branch: workspace.branch,
    repos: workspace.repos.map((repo) => ({
      repoName: repo.repo_name,
      sourceRepo: repo.source_repo,
      path: repo.worktree_path,
      branch: repo.branch,
    })),
  }));
}
