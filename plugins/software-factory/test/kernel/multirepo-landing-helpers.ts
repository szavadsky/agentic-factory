/** Fixtures shared by the multi-repo landing tests. */

import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { commitAll } from "../../src/core/git/commit.js";
import { Repo } from "../../src/core/git/repo.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import type { FakeHarness } from "../../src/harness/fake/index.js";
import {
  loadConfigs,
  resolveGoalRepos,
  resolveLaunchTarget,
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
import { makeTmp, makeTmpPath } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { DEFAULT_RUN_YAML } from "./e2e-helpers.js";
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
  removeTreeSync(probe.dir);
}

export const countCwd = (probe: Probe): string =>
  `echo "$PWD" >> ${shellQuote(probe.count)}`;

/** Red once with a bun-style failure, then green on the same tree. */
export function flakyCommand(probe: GateProbe): string {
  return (
    `echo run >> ${shellQuote(probe.count)}; ` +
    `if [ -f ${shellQuote(probe.marker)} ]; then exit 0; ` +
    `else touch ${shellQuote(probe.marker)}; ` +
    `printf 'src/a.test.ts:\\n(fail) suite > flaky test\\n'; exit 1; fi`
  );
}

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
  options: {
    process?: Record<string, unknown>;
    gateBaseline?: boolean;
  } = {},
): Workspace {
  const { repo: app, goal } = setupFlowRepo({
    goal: "multi",
    gates,
    setup,
    gateBaseline: options.gateBaseline === true,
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
      ...(options.gateBaseline ? { gateBaseline: true } : {}),
    }),
  );
  app.commit("repo manifest");
  return { projects, goal };
}

export interface NestedWorkspace {
  root: string;
  launchDir: string;
  projects: TmpRepo[];
}

export function makeNestedWorkspace(
  relativePaths: readonly string[],
): NestedWorkspace {
  const root = makeTmp("nested-ws-");
  const launchDir = path.join(root, "ws");
  const projects = relativePaths.map((rel) =>
    createTmpRepo({ dir: path.join(launchDir, rel) }),
  );
  fs.mkdirSync(launchDir, { recursive: true });
  const factoryDir = path.join(launchDir, ".factory");
  fs.mkdirSync(factoryDir, { recursive: true });
  const entries = relativePaths.map((rel, index) => {
    return `  <project name="project-${index}" path="${rel}" />`;
  });
  fs.writeFileSync(
    path.join(factoryDir, "repos.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<manifest>\n  <default revision="main" />\n${entries.join("\n")}\n</manifest>\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(factoryDir, "repo.yaml"),
    yaml.stringify({
      baseBranch: "main",
      gitBackEnd: { name: "repo-xml", layout: ".factory/repos.xml" },
      setup: [],
      artifactRoot: ".factory/artifacts",
      gates: [{ id: "green", command: "true" }],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(factoryDir, "run.yaml"),
    `${DEFAULT_RUN_YAML}worktreeRoot: ${JSON.stringify(path.join(root, "wt"))}\n` +
      `sessions:\n  dir: ${JSON.stringify(path.join(root, "sessions"))}\n  keepRuns: 1\n  retention: short\n`,
    "utf8",
  );
  return { root, launchDir, projects };
}

export async function makeRepoSetRuntime(
  projects: readonly TmpRepo[],
  goal: string,
  harnesses: Record<string, FakeHarness> = {},
): Promise<KernelRuntime> {
  return runtimeAt(resolveLaunchTarget(projects[0]!.dir), goal, harnesses);
}

export async function makeWorkspaceRuntime(
  launchDir: string,
  goal: string,
  harnesses: Record<string, FakeHarness> = {},
): Promise<KernelRuntime> {
  return runtimeAt(resolveLaunchTarget(launchDir), goal, harnesses);
}

async function runtimeAt(
  target: ReturnType<typeof resolveLaunchTarget>,
  goal: string,
  harnesses: Record<string, FakeHarness>,
): Promise<KernelRuntime> {
  const configs = loadConfigs(target);
  const { paths, repoPaths } = resolveGoalRepos(configs, target, goal);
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
    target,
    paths,
    configs,
    repo: repos[0]!,
    repos,
    repoPaths,
    store,
    harnesses: new Map(Object.entries(harnesses)),
    prompts: loadPrompts(configs.process, target.root, {
      aliases: configs.run.aliases,
      run: configs.run,
      repo: configs.repo,
    }),
    limits: toLimits(configs),
    exhaustedPools: new Map(),
    failedTiers: new Map(),
    infraHandling: await loadInfraHandling(paths.recordsDir),
    // Hermetic prices: the repo-local cache, never the network.
    priceSource: {
      cachePath: path.join(target.root, ".factory/price-cache.json"),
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
  const wt = makeTmpPath("factory-branch-wt-");
  try {
    repo.git(["worktree", "add", "--force", wt, branch]);
    fs.writeFileSync(path.join(wt, rel), content, "utf8");
    repo.git(["add", rel], { cwd: wt });
    repo.git(["commit", "-m", message], { cwd: wt });
    return headOf(repo, branch);
  } finally {
    repo.git(["worktree", "remove", "--force", wt], { allowFail: true });
    removeTreeSync(wt);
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
        ending: { ending: "integrate" },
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

/** How many times the probed command has run. */
export function runs(probe: Probe): number {
  return gateLines(probe).length;
}
