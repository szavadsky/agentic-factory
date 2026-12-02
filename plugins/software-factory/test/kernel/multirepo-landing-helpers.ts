/** Fixtures shared by the multi-repo landing tests. */

import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { commitAll } from "../../src/core/git/commit.js";
import { Repo } from "../../src/core/git/repo.js";
import type { FakeHarness } from "../../src/harness/fake/index.js";
import {
  GROVE_INSTALL_COMMAND,
  GROVE_MIN_VERSION,
  groveMeetsFloor,
  groveVersion,
} from "../../src/kernel/backends/grove.js";
import {
  loadConfigs,
  resolveGoalRepos,
  toLimits,
} from "../../src/kernel/config.js";
import { derive } from "../../src/kernel/derive.js";
import { runTaskGates } from "../../src/kernel/flow-gates.js";
import { loadInfraHandling } from "../../src/kernel/infra-handling.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  prepareIntegrationCheckout,
} from "../../src/kernel/worktree.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import { setupFlowRepo } from "./s2-helpers.js";

export interface Probe {
  dir: string;
  count: string;
}

/** A probe whose gate records its runs and leaves a red-once marker. */
export interface GateProbe extends Probe {
  marker: string;
}

export interface Workspace {
  projects: TmpRepo[];
  goal: string;
}

export function makeProbe(prefix: string): Probe {
  const dir = makeTmp(prefix);
  return { dir, count: path.join(dir, "count") };
}

export function makeGateProbe(prefix: string): GateProbe {
  const probe = makeProbe(prefix);
  return { ...probe, marker: path.join(probe.dir, "marker") };
}

export function gateLines(probe: Probe): string[] {
  try {
    return fs
      .readFileSync(probe.count, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
  } catch {
    return [];
  }
}

export function cleanupProbe(probe: Probe): void {
  fs.rmSync(probe.dir, { recursive: true, force: true });
}

export const countCwd = (probe: Probe): string =>
  `echo "$PWD" >> '${probe.count}'`;

function manifestXml(projects: readonly TmpRepo[]): string {
  const entries = projects.map((repo) => {
    const name = path.basename(repo.dir);
    return `  <project name="${name}" path="${name}" />`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<manifest>\n  <default revision="main" />\n${entries.join("\n")}\n</manifest>\n`;
}

export function makeWorkspace(
  projectsCount: number,
  gates: {
    id: string;
    command: string;
    tier?: "fast" | "slow";
    describe?: string;
  }[],
  setup: string[] = [],
  options: { process?: Record<string, unknown> } = {},
): Workspace {
  const { repo: app, goal } = setupFlowRepo({
    goal: "multi",
    gates,
    setup,
    ...(options.process ? { process: options.process } : {}),
  });
  const siblings = Array.from({ length: projectsCount - 1 }, () =>
    createTmpRepo({ dir: makeTmp("sibling-") }),
  );
  const projects = [app, ...siblings];
  app.writeFile("repos.xml", manifestXml(projects));
  app.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({
      baseBranch: "main",
      gitBackEnd: { name: "repo-xml", layout: "repos.xml" },
      setup,
      gates,
    }),
  );
  app.commit("repo manifest");
  return { projects, goal };
}

export async function makeRepoSetRuntime(
  projects: readonly TmpRepo[],
  goal: string,
  harnesses: Record<string, FakeHarness> = {},
): Promise<KernelRuntime> {
  const app = projects[0]!;
  const configs = loadConfigs(app.dir);
  const { paths, repoPaths } = resolveGoalRepos(configs, app.dir, goal);
  const store = createArtifactStore(paths, configs.process.taskTypes);
  await store.ensureLayout();
  const repos = repoPaths.map(
    (entry) =>
      new Repo({
        mainRoot: entry.repoRoot,
        worktreeRoot: entry.worktreeRoot,
        identity: configs.repo.identity,
      }),
  );
  const runtime: KernelRuntime = {
    paths,
    configs,
    repo: repos[0]!,
    repos,
    repoPaths,
    store,
    harnesses: new Map(Object.entries(harnesses)),
    prompts: loadPrompts(configs.process, app.dir, {
      aliases: configs.run.aliases,
      run: configs.run,
      repo: configs.repo,
    }),
    limits: toLimits(configs),
    exhaustedPools: new Map(),
    failedTiers: new Set(),
    infraHandling: await loadInfraHandling(paths.recordsDir),
    // Hermetic prices: the repo-local cache, never the network.
    priceSource: {
      cachePath: path.join(app.dir, ".factory/price-cache.json"),
      fetchModels: async () => {
        throw new Error("price fetch disabled in tests");
      },
    },
  };
  await prepareIntegrationCheckout(runtime);
  return runtime;
}

export function treeOf(repo: TmpRepo, ref: string, cwd = repo.dir): string {
  return repo.git(["rev-parse", `${ref}^{tree}`], { cwd }).stdout.trim();
}

export function headOf(repo: TmpRepo, ref: string): string {
  return repo.git(["rev-parse", ref]).stdout.trim();
}

export function commitOnBranch(
  repo: TmpRepo,
  branch: string,
  rel: string,
  content: string,
  message: string,
): string {
  const wt = makeTmp("factory-branch-wt-");
  try {
    repo.git(["worktree", "add", "--force", wt, branch]);
    fs.writeFileSync(path.join(wt, rel), content, "utf8");
    repo.git(["add", rel], { cwd: wt });
    repo.git(["commit", "-m", message], { cwd: wt });
    return headOf(repo, branch);
  } finally {
    repo.git(["worktree", "remove", "--force", wt], { allowFail: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
}

export async function commitWorktree(
  repo: Repo,
  tmpRepo: TmpRepo,
  wt: string,
  rel: string,
  content: string,
  message: string,
): Promise<string> {
  fs.writeFileSync(path.join(wt, rel), content, "utf8");
  await commitAll(repo, wt, message);
  return treeOf(tmpRepo, "HEAD", wt);
}

export async function runChecksFor(
  runtime: KernelRuntime,
  file: TaskFile,
  worktree: string,
): Promise<void> {
  await runTaskGates(
    runtime,
    file,
    { iteration: 1, slug: file.slug, round: 1 },
    worktree,
    new Set(),
    await runtime.store.listRecords(),
  );
}

export async function seedApprovedReview(
  runtime: KernelRuntime,
  file: TaskFile,
): Promise<void> {
  await runtime.store.writeTask(file);
  const base = {
    iteration: 1,
    slug: file.slug,
    round: 1,
    actor: "agent" as const,
  };
  await runtime.store.appendRecord(
    { ...base, step: "implement" },
    { ok: true },
  );
  await runtime.store.appendRecord(
    { ...base, step: "review" },
    {
      ok: true,
      outcome: {
        status: "done",
        summary: "approved",
        verdict: "approve",
        concerns: [],
        forward: [],
      },
    },
  );
}

export async function prepareApprovedTask(
  runtime: KernelRuntime,
  projects: readonly TmpRepo[],
  slug: string,
  commitEveryRepo: boolean,
): Promise<{
  file: TaskFile;
  ensured: Awaited<ReturnType<typeof ensureTaskWorktree>>;
}> {
  const file = task(slug);
  await seedApprovedReview(runtime, file);
  const ensured = await ensureTaskWorktree(runtime, file);
  expect(ensured.error).toBeUndefined();
  for (const [index, repo] of projects.entries()) {
    if (!commitEveryRepo && index > 0) continue;
    await commitWorktree(
      runtime.repos[index]!,
      repo,
      ensured.repos[index]!.path,
      `${slug}-${index}.txt`,
      `${slug} in ${index}\n`,
      `${slug} work ${index}`,
    );
  }
  return { file, ensured };
}

export async function taskStateOf(runtime: KernelRuntime, slug: string) {
  return derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  ).tasks[slug]!;
}

export function branchTips(
  projects: readonly TmpRepo[],
  branch: string,
): string[] {
  return projects.map((repo) => headOf(repo, branch));
}

/**
 * Ensures the real `gw` binary is on PATH at or above `GROVE_MIN_VERSION`.
 * Missing or below-floor binaries fail loudly with the install command — never a skip.
 */
export function assertGroveAvailable(): string {
  const result = spawnSync("gw", ["--version"], {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.error || result.status !== 0) {
    const reason = result.error
      ? "gw is not on PATH"
      : `gw --version failed (${result.status ?? "no exit code"})`;
    throw new Error(`${reason}; install with: ${GROVE_INSTALL_COMMAND}`);
  }
  const version = groveVersion(`${result.stdout}\n${result.stderr}`);
  if (version === undefined) {
    throw new Error(
      `gw --version printed no version; install with: ${GROVE_INSTALL_COMMAND}`,
    );
  }
  if (!groveMeetsFloor(version)) {
    throw new Error(
      `gw ${version} is older than the floor ${GROVE_MIN_VERSION}; upgrade with: ${GROVE_INSTALL_COMMAND}`,
    );
  }
  return version;
}
