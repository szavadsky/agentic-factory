/**
 * Turn prompt-variable wiring (`buildVars`) over a grove-shaped ensured tree:
 * every repo's worktree lives at `<workspace>/<repo name>`, and `worktrees`
 * names those paths rather than the repo-xml fallback.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { repositoryId } from "../../src/kernel/config/paths.js";
import type { StepRun } from "../../src/kernel/flow-state.js";
import { buildVars } from "../../src/kernel/flow-turn.js";
import type { TaskState } from "../../src/kernel/types.js";
import {
  repoTaskWorktreePath,
  taskBranchName,
} from "../../src/kernel/worktree.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import {
  headOf,
  makeRepoSetRuntime,
  makeWorkspace,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

/** A minimal `StepRun` with a real git primary checkout at `<workspace>/<repo name>`. */
async function makeGroveStepRun(opts: { resolve?: boolean } = {}): Promise<{
  run: StepRun;
  fallbacks: string[];
  cleanup: () => void;
}> {
  const workspace = makeWorkspace(2, [
    { id: "readme", command: "test -f README.md" },
  ]);
  const groveParent = makeTmp("factory-grove-wiring-");
  const file = task("alpha");
  const groveRoot = path.join(groveParent, file.slug);
  try {
    const runtime = await makeRepoSetRuntime(
      workspace.projects,
      workspace.goal,
    );
    const branch = taskBranchName(runtime, file.slug);
    const startPoint = headOf(workspace.projects[0]!, "main");
    const repos = runtime.repoPaths.map((paths, index) => {
      const repoPath = path.join(groveRoot, path.basename(paths.repoRoot));
      fs.mkdirSync(path.dirname(repoPath), { recursive: true });
      workspace.projects[index]!.git([
        "worktree",
        "add",
        "-b",
        branch,
        repoPath,
        "HEAD",
      ]);
      return {
        repoRoot: paths.repoRoot,
        path: repoPath,
        branch,
        created: true,
        startPoint,
      };
    });
    const fallbacks = runtime.repoPaths.map((paths) =>
      repoTaskWorktreePath(runtime, file.slug, paths),
    );
    const flow = runtime.configs.process.flows[file.flow]!;
    const step = flow.steps[0]!;
    const state: TaskState = {
      status: "running",
      turns: 0,
      round: 1,
      launches: {},
      kind: file.kind,
      flow: file.flow,
      phase: "implement",
    };
    const run: StepRun = {
      runtime,
      task: file,
      state,
      iteration: 1,
      step,
      flow,
      records: [],
      ensured: {
        ...repos[0]!,
        repos,
        combinedPath: groveRoot,
      },
      fix: false,
      resolveStep: Boolean(opts.resolve),
      amendedFirstTurn: false,
      keptBranch: false,
      pendingResolve: null,
      resolveIsCreation: false,
      resolveIsFirstTurn: false,
      startPoint,
      preexisting: new Set(),
      trivial: false,
      relaunch: false,
      lastCall: false,
      ...(opts.resolve
        ? {
            resolve: {
              head: startPoint,
              conflicts: ["README.md"],
              snapshot: {} as NonNullable<StepRun["resolve"]>["snapshot"],
            },
          }
        : {}),
    };
    return {
      run,
      fallbacks,
      cleanup: () => {
        for (const repo of workspace.projects) cleanupFlowRepo(repo);
        fs.rmSync(groveParent, { recursive: true, force: true });
      },
    };
  } catch (err) {
    for (const repo of workspace.projects) cleanupFlowRepo(repo);
    fs.rmSync(groveParent, { recursive: true, force: true });
    throw err;
  }
}

describe("grove prompt wiring via buildVars", () => {
  it("passes ensured.repos so worktrees names the <workspace>/<repo name> paths", async () => {
    const { run, fallbacks, cleanup } = await makeGroveStepRun();
    try {
      await buildVars(run);
      const worktrees = run.vars?.worktrees ?? "";
      for (const [index, repo] of run.ensured.repos.entries()) {
        expect(worktrees).toContain(
          `\`${repositoryId(repo.repoRoot)}\`: \`${repo.path}\``,
        );
        expect(worktrees).not.toContain(fallbacks[index]!);
      }
    } finally {
      cleanup();
    }
  });

  it("keeps grove worktree paths when resolving a merge conflict", async () => {
    const { run, fallbacks, cleanup } = await makeGroveStepRun({
      resolve: true,
    });
    try {
      await buildVars(run);
      const worktrees = run.vars?.worktrees ?? "";
      for (const [index, repo] of run.ensured.repos.entries()) {
        expect(worktrees).toContain(
          `\`${repositoryId(repo.repoRoot)}\`: \`${repo.path}\``,
        );
        expect(worktrees).not.toContain(fallbacks[index]!);
      }
    } finally {
      cleanup();
    }
  });
});
