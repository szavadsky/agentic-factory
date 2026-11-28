import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { commitAll } from "../../src/core/git/commit.js";
import { Repo } from "../../src/core/git/repo.js";
import {
  loadConfigs,
  resolveGoalRepos,
  toLimits,
} from "../../src/kernel/config.js";
import { derive } from "../../src/kernel/derive.js";
import { runTaskGates } from "../../src/kernel/flow-gates.js";
import { loadInfraHandling } from "../../src/kernel/infra-handling.js";
import { judgeGoalHead, mergeTask } from "../../src/kernel/integrate.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import {
  ensureTaskWorktree,
  prepareIntegrationCheckout,
} from "../../src/kernel/worktree.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, setupFlowRepo } from "./s2-helpers.js";

interface Probe {
  dir: string;
  count: string;
}

interface Workspace {
  projects: TmpRepo[];
  goal: string;
}

function makeProbe(prefix: string): Probe {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, count: path.join(dir, "count") };
}

function gateRuns(probe: Probe): number {
  try {
    const text = fs.readFileSync(probe.count, "utf8").trim();
    return text === "" ? 0 : text.split("\n").length;
  } catch {
    return 0;
  }
}

function cleanupProbe(probe: Probe): void {
  fs.rmSync(probe.dir, { recursive: true, force: true });
}

const countCommand = (probe: Probe): string => `echo run >> '${probe.count}'`;

function manifestXml(projects: readonly TmpRepo[]): string {
  const entries = projects.map((repo) => {
    const name = path.basename(repo.dir);
    return `  <project name="${name}" path="${name}" />`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<manifest>\n  <default revision="main" />\n${entries.join("\n")}\n</manifest>\n`;
}

function makeWorkspace(
  projectsCount: number,
  gates: { id: string; command: string }[],
): Workspace {
  const { repo: app, goal } = setupFlowRepo({ goal: "multi", gates });
  const parent = path.dirname(app.dir);
  const siblings = Array.from({ length: projectsCount - 1 }, () =>
    createTmpRepo({ dir: fs.mkdtempSync(path.join(parent, "sibling-")) }),
  );
  const projects = [app, ...siblings];
  app.writeFile("repos.xml", manifestXml(projects));
  app.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({
      baseBranch: "main",
      manifest: "repos.xml",
      setup: [],
      gates,
    }),
  );
  app.commit("repo manifest");
  return { projects, goal };
}

async function makeRepoSetRuntime(
  projects: readonly TmpRepo[],
  goal: string,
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
  for (const project of projects) {
    const has = project.git(
      ["rev-parse", "--verify", "--quiet", paths.integrationBranch],
      { allowFail: true },
    ).code;
    if (has !== 0) project.createBranch(paths.integrationBranch);
  }
  const runtime: KernelRuntime = {
    paths,
    configs,
    repo: repos[0]!,
    repos,
    repoPaths,
    store,
    harnesses: new Map(),
    prompts: loadPrompts(configs.process, app.dir, {
      aliases: configs.run.aliases,
      run: configs.run,
    }),
    limits: toLimits(configs),
    exhaustedPools: new Map(),
    failedTiers: new Set(),
    infraHandling: await loadInfraHandling(paths.recordsDir),
  };
  await prepareIntegrationCheckout(runtime);
  return runtime;
}

function treeOf(repo: TmpRepo, ref: string, cwd = repo.dir): string {
  return repo.git(["rev-parse", `${ref}^{tree}`], { cwd }).stdout.trim();
}

function commitOnBranch(
  repo: TmpRepo,
  branch: string,
  rel: string,
  content: string,
  message: string,
): string {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "factory-branch-wt-"));
  try {
    repo.git(["worktree", "add", wt, branch]);
    fs.writeFileSync(path.join(wt, rel), content, "utf8");
    repo.git(["add", rel], { cwd: wt });
    repo.git(["commit", "-m", message], { cwd: wt });
    return treeOf(repo, branch);
  } finally {
    repo.git(["worktree", "remove", "--force", wt], { allowFail: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
}

async function commitWorktree(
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

async function runChecksFor(
  runtime: KernelRuntime,
  file: TaskFile,
  worktree: string,
) {
  await runTaskGates(
    runtime,
    file,
    { iteration: 1, slug: file.slug, round: 1 },
    worktree,
    new Set(),
    await runtime.store.listRecords(),
  );
  return (await runtime.store.listRecords()).filter(
    (r) => r.slug === file.slug && r.step === "checks",
  );
}

async function seedApprovedReview(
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

async function prepareApprovedTask(
  runtime: KernelRuntime,
  app: TmpRepo,
  slug: string,
  rel: string,
) {
  const file = task(slug);
  await seedApprovedReview(runtime, file);
  const ensured = await ensureTaskWorktree(runtime, file);
  expect(ensured.error).toBeUndefined();
  const tree0 = await commitWorktree(
    runtime.repos[0]!,
    app,
    ensured.repos[0]!.path,
    rel,
    `${slug}\n`,
    `${slug} work`,
  );
  await runChecksFor(runtime, file, ensured.path);
  return { file, ensured, tree0 };
}

async function taskStateOf(runtime: KernelRuntime, slug: string) {
  return derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  ).tasks[slug]!;
}

describe("multi-repo tree tuple keys", () => {
  it("reuses judged task checks on an unchanged tuple and re-runs when either repo changes", async () => {
    const probe = makeProbe("factory-multirepo-checks-");
    const { projects, goal } = makeWorkspace(2, [
      { id: "count", command: countCommand(probe) },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const file = task("alpha");
      await runtime.store.writeTask(file);
      const ensured = await ensureTaskWorktree(runtime, file);
      expect(ensured.error).toBeUndefined();

      const wt0 = ensured.repos[0]!.path;
      const wt1 = ensured.repos[1]!.path;
      const t0 = treeOf(app, "HEAD", wt0);
      const t1 = treeOf(sibling, "HEAD", wt1);

      const first = await runChecksFor(runtime, file, ensured.path);
      expect(gateRuns(probe)).toBe(1);
      expect(first[0]!.tree).toBe(`${t0}:${t1}`);

      const reused = await runChecksFor(runtime, file, ensured.path);
      expect(gateRuns(probe)).toBe(1);
      expect(reused).toHaveLength(2);
      expect(reused[1]!.reusedFrom).toBe(reused[0]!.seq);
      expect(reused[1]!.tree).toBe(`${t0}:${t1}`);

      // Change only the sibling repo: invalidates the tuple and re-runs gates.
      const t1Next = await commitWorktree(
        runtime.repos[1]!,
        sibling,
        wt1,
        "sib.txt",
        "v1\n",
        "sibling change",
      );
      expect(t1Next).not.toBe(t1);
      const afterSib = await runChecksFor(runtime, file, ensured.path);
      expect(gateRuns(probe)).toBe(2);
      expect(afterSib[2]!.reusedFrom).toBeUndefined();
      expect(afterSib[2]!.tree).toBe(`${t0}:${t1Next}`);

      const reusedSib = await runChecksFor(runtime, file, ensured.path);
      expect(gateRuns(probe)).toBe(2);
      expect(reusedSib[3]!.reusedFrom).toBe(afterSib[2]!.seq);

      // Change only the manifest repo: invalidates again and re-runs gates.
      const t0Next = await commitWorktree(
        runtime.repos[0]!,
        app,
        wt0,
        "app.txt",
        "v1\n",
        "app change",
      );
      expect(t0Next).not.toBe(t0);
      const afterApp = await runChecksFor(runtime, file, ensured.path);
      expect(gateRuns(probe)).toBe(3);
      expect(afterApp[4]!.reusedFrom).toBeUndefined();
      expect(afterApp[4]!.tree).toBe(`${t0Next}:${t1Next}`);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  }, 90_000);

  it("keys goal-head reuse on the per-repo integration tree tuple", async () => {
    const probe = makeProbe("factory-multirepo-goal-head-");
    const { projects, goal } = makeWorkspace(2, [
      { id: "count", command: countCommand(probe) },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const h0 = treeOf(app, branch);
      const h1 = treeOf(sibling, branch);

      const first = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(gateRuns(probe)).toBe(1);
      expect(first?.record.tree).toBe(`${h0}:${h1}`);

      const again = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(gateRuns(probe)).toBe(1);
      expect(again?.record.seq).toBe(first!.record.seq);

      // Move only the sibling repo's integration head: re-runs goal-head.
      const h1Next = commitOnBranch(
        sibling,
        branch,
        "sib-head.txt",
        "v1\n",
        "move sibling head",
      );
      const movedSibling = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(gateRuns(probe)).toBe(2);
      expect(movedSibling?.record.seq).toBeGreaterThan(first!.record.seq);
      expect(movedSibling?.record.tree).toBe(`${h0}:${h1Next}`);

      const reusedSibling = await judgeGoalHead(
        runtime,
        2,
        await runtime.store.listRecords(),
      );
      expect(gateRuns(probe)).toBe(2);
      expect(reusedSibling?.record.seq).toBe(movedSibling!.record.seq);

      // Move only the manifest repo's integration head: re-runs goal-head.
      const checkout = runtime.paths.goalCheckout;
      fs.writeFileSync(path.join(checkout, "app-head.txt"), "v1\n", "utf8");
      app.git(["add", "app-head.txt"], { cwd: checkout });
      app.git(["commit", "-m", "move app head"], { cwd: checkout });
      const h0Next = treeOf(app, branch);
      const movedApp = await judgeGoalHead(
        runtime,
        2,
        await runtime.store.listRecords(),
      );
      expect(gateRuns(probe)).toBe(3);
      expect(movedApp?.record.seq).toBeGreaterThan(movedSibling!.record.seq);
      expect(movedApp?.record.tree).toBe(`${h0Next}:${h1Next}`);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  }, 90_000);

  it("reuses merge-checks on an unchanged tuple and re-runs when the sibling repo moves", async () => {
    const probe = makeProbe("factory-multirepo-merge-");
    const { projects, goal } = makeWorkspace(2, [
      { id: "count", command: countCommand(probe) },
    ]);
    const [app, sibling] = projects as [TmpRepo, TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const branch = runtime.paths.integrationBranch;
      const h1 = treeOf(sibling, branch);

      // Task alpha: unchanged sibling head reuses task checks during merge.
      const { file: alpha, tree0: alphaTree0 } = await prepareApprovedTask(
        runtime,
        app,
        "alpha",
        "alpha.txt",
      );
      expect(gateRuns(probe)).toBe(1);

      await mergeTask(runtime, alpha, 1, await taskStateOf(runtime, "alpha"));
      expect(gateRuns(probe)).toBe(1);
      const alphaRecords = await runtime.store.listRecords();
      expect(
        alphaRecords.filter(
          (r) => r.slug === "alpha" && r.step === "merge-checks",
        ),
      ).toHaveLength(0);
      const alphaMerge = alphaRecords.find(
        (r) => r.slug === "alpha" && r.step === "merge" && r.ok === true,
      );
      expect(alphaMerge?.cause?.detail).toContain(
        `skipped merge-checks: merged tree equals checked tree ${alphaTree0}:${h1}`,
      );

      // Task beta: moving only the sibling head invalidates merge-check reuse.
      const { file: beta } = await prepareApprovedTask(
        runtime,
        app,
        "beta",
        "beta.txt",
      );
      expect(gateRuns(probe)).toBe(2);

      // Move sibling's integration head while app's remains unchanged since beta gated.
      const h1Next = commitOnBranch(
        sibling,
        branch,
        "sib-concurrent.txt",
        "concurrent\n",
        "sibling concurrent landing",
      );

      await mergeTask(runtime, beta, 1, await taskStateOf(runtime, "beta"));
      expect(gateRuns(probe)).toBe(3);

      const recordsAfterBeta = await runtime.store.listRecords();
      const betaMergeChecks = recordsAfterBeta.filter(
        (r) => r.slug === "beta" && r.step === "merge-checks",
      );
      expect(betaMergeChecks).toHaveLength(1);
      expect(betaMergeChecks[0]!.tree).toBe(`${treeOf(app, branch)}:${h1Next}`);

      // Goal-head reuses the merge-checks verdict on the same landed tuple.
      const headJudgement = await judgeGoalHead(runtime, 1, recordsAfterBeta);
      expect(gateRuns(probe)).toBe(3);
      expect(headJudgement?.record.seq).toBe(betaMergeChecks[0]!.seq);
    } finally {
      for (const repo of projects) cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  }, 90_000);

  it("uses the single SHA directly as the tuple of one for a one-repo manifest", async () => {
    const probe = makeProbe("factory-multirepo-one-");
    const { projects, goal } = makeWorkspace(1, [
      { id: "count", command: countCommand(probe) },
    ]);
    const [app] = projects as [TmpRepo];
    try {
      const runtime = await makeRepoSetRuntime(projects, goal);
      const { file, tree0: soloTree } = await prepareApprovedTask(
        runtime,
        app,
        "solo",
        "solo.txt",
      );
      const checks = (await runtime.store.listRecords()).filter(
        (r) => r.slug === "solo" && r.step === "checks",
      );
      expect(checks[0]!.tree).toBe(soloTree);
      expect(checks[0]!.tree).not.toContain(":");

      await mergeTask(runtime, file, 1, await taskStateOf(runtime, "solo"));
      expect(gateRuns(probe)).toBe(1);

      const headJudgement = await judgeGoalHead(
        runtime,
        1,
        await runtime.store.listRecords(),
      );
      expect(gateRuns(probe)).toBe(1);
      expect(headJudgement?.record.seq).toBe(checks[0]!.seq);
    } finally {
      cleanupFlowRepo(app);
      cleanupProbe(probe);
    }
  }, 90_000);
});
