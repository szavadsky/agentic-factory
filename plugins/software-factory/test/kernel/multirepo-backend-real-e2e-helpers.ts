import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { initGoal } from "../../src/cli/commands.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { loadConfigs, resolveGoalRepos } from "../../src/kernel/config.js";
import { prepareLaunch } from "../../src/kernel/launch-setup.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  BaseFollowConflictError,
  prepareIntegrationCheckout,
} from "../../src/kernel/worktree.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { DEFAULT_RUN_YAML } from "./e2e-helpers.js";
import {
  assertGroveAvailable,
  cleanupProbe,
  commitOnBranch,
  countCwd,
  headOf,
  makeProbe,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

export type LayoutKind = "git" | "repo-xml" | "grove";

export interface LayoutSpec {
  layout: LayoutKind;
  repoNames: readonly string[];
  gitBackEnd: "git" | { name: "repo-xml" | "grove"; layout: string };
}

export const LAYOUTS: readonly LayoutSpec[] = [
  {
    layout: "git",
    repoNames: ["app"],
    gitBackEnd: "git",
  },
  {
    layout: "repo-xml",
    repoNames: ["app", "lib", "backend"],
    gitBackEnd: { name: "repo-xml", layout: "repos.xml" },
  },
  {
    layout: "grove",
    repoNames: ["app", "lib", "backend"],
    gitBackEnd: { name: "grove", layout: "grove.toml" },
  },
];

export const GOAL = "demo";

export interface BackendFixture {
  spec: LayoutSpec;
  root: string;
  projects: TmpRepo[];
  app: TmpRepo;
  probe: ReturnType<typeof makeProbe>;
  harness: FakeHarness;
}

function createBareRemote(barePath: string): void {
  fs.mkdirSync(path.dirname(barePath), { recursive: true });
  execFileSync("git", ["init", "--bare", "-b", "main", barePath], {
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function layoutConfigBody(
  spec: LayoutSpec,
): Record<string, string> | undefined {
  if (spec.layout === "repo-xml") {
    const projects = spec.repoNames
      .map((name) => `  <project name="${name}" path="${name}" />`)
      .join("\n");
    return {
      "repos.xml": `<?xml version="1.0" encoding="UTF-8"?>\n<manifest>\n  <default revision="main" />\n${projects}\n</manifest>\n`,
    };
  }
  if (spec.layout === "grove") {
    return {
      "grove.toml": `repo_dirs = [".."]\n\n[presets.${GOAL}]\nrepos = [${spec.repoNames
        .map((name) => JSON.stringify(name))
        .join(", ")}]\n`,
    };
  }
  return undefined;
}

export function buildFixture(spec: LayoutSpec): BackendFixture {
  if (spec.layout === "grove") assertGroveAvailable();

  const root = makeTmp(`factory-real-e2e-${spec.layout}-`);
  const bareDir = path.join(root, "bare");
  const wsDir = path.join(root, "ws");
  const probe = makeProbe(`factory-real-e2e-probe-${spec.layout}-`);

  const projects = spec.repoNames.map((name) => {
    const barePath = path.join(bareDir, `${name}.git`);
    createBareRemote(barePath);
    const repo = createTmpRepo({ dir: path.join(wsDir, name) });
    repo.git(["remote", "add", "origin", barePath]);
    repo.git(["push", "-u", "origin", "main"]);
    return repo;
  });

  const app = projects[0]!;
  app.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      gitBackEnd: spec.gitBackEnd,
      setup: [],
      gates: [{ id: "cwd", command: countCwd(probe) }],
    }),
  );
  app.writeFile(
    ".factory/run.yaml",
    `${DEFAULT_RUN_YAML}sessions:\n  dir: ${JSON.stringify(path.join(root, "sessions"))}\n  keepRuns: 1\n  retention: short\n`,
  );
  const extraFiles = layoutConfigBody(spec);
  if (extraFiles) {
    for (const [rel, body] of Object.entries(extraFiles)) {
      app.writeFile(rel, body);
    }
  }
  app.commit("factory config and layout");
  app.git(["push", "origin", "main"]);

  return {
    spec,
    root,
    projects,
    app,
    probe,
    harness: new FakeHarness({ id: "fake" }),
  };
}

export function cleanupFixture(fixture: BackendFixture): void {
  for (const repo of fixture.projects) cleanupFlowRepo(repo);
  cleanupProbe(fixture.probe);
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

export async function withPreparedRuntime<T>(
  fixture: BackendFixture,
  fn: (runtime: KernelRuntime) => Promise<T>,
): Promise<T> {
  const prepared = await prepareLaunch({
    repo: fixture.app.dir,
    goal: GOAL,
    harnesses: { fake: fixture.harness },
    priceSource: testPriceSource(fixture.app.dir),
  });
  try {
    return await fn(prepared.runtime);
  } finally {
    prepared.closeRunLog();
    prepared.lock.release();
    prepared.uninstall?.();
  }
}

export function hasBranch(repo: TmpRepo, branch: string): boolean {
  return (
    repo.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
      allowFail: true,
    }).code === 0
  );
}

export function parentShas(repo: TmpRepo, ref: string): string[] {
  return repo
    .git(["rev-list", "--parents", "-n", "1", ref])
    .stdout.trim()
    .split(" ")
    .slice(1);
}

/** Phase 1: goal init, layout resolution, preflight, goal-ref cut & deleted-ref recovery. */
export async function verifySetupAndGoalRefs(
  fixture: BackendFixture,
): Promise<void> {
  const intentPath = path.join(fixture.root, "INTENT.md");
  fs.writeFileSync(intentPath, "# Goal\n\nVerify backend e2e.\n", "utf8");
  const initRes = await initGoal({
    repo: fixture.app.dir,
    goal: GOAL,
    intent: intentPath,
  });
  expect(fs.existsSync(initRes.goalDir)).toBe(true);

  const configs = loadConfigs(fixture.app.dir);
  const resolved = resolveGoalRepos(configs, fixture.app.dir, GOAL);
  expect(resolved.repoPaths.map((p) => path.resolve(p.repoRoot))).toEqual(
    fixture.projects.map((p) => path.resolve(p.dir)),
  );

  await withPreparedRuntime(fixture, async (runtime) => {
    await recoverLaunch(runtime);
    const baselines = (await runtime.store.listRecords()).filter(
      (record) => record.step === "baseline",
    );
    expect(baselines).toHaveLength(fixture.projects.length);
    for (const repo of fixture.projects) {
      expect(hasBranch(repo, runtime.paths.integrationBranch)).toBe(true);
      expect(headOf(repo, runtime.paths.integrationBranch)).toBe(
        headOf(repo, "main"),
      );
    }

    const targetIdx = fixture.projects.length - 1;
    const targetRepo = fixture.projects[targetIdx]!;
    const targetCheckout = runtime.repoPaths[targetIdx]!.goalCheckout;
    targetRepo.git(["worktree", "remove", "--force", targetCheckout]);
    targetRepo.git(["branch", "-D", runtime.paths.integrationBranch]);
    expect(hasBranch(targetRepo, runtime.paths.integrationBranch)).toBe(false);
  });

  await withPreparedRuntime(fixture, async (runtime) => {
    await recoverLaunch(runtime);
    const targetIdx = fixture.projects.length - 1;
    const targetRepo = fixture.projects[targetIdx]!;
    expect(hasBranch(targetRepo, runtime.paths.integrationBranch)).toBe(true);
    expect(fs.existsSync(runtime.repoPaths[targetIdx]!.goalCheckout)).toBe(
      true,
    );
  });
}

/** Phase 2: base follow across fast-forward, clean merge, and conflict + recovery. */
export async function verifyBaseFollow(fixture: BackendFixture): Promise<void> {
  await withPreparedRuntime(fixture, async (runtime) => {
    const branch = runtime.paths.integrationBranch;
    const followIdx = fixture.projects.length > 1 ? 1 : 0;
    const followRepo = fixture.projects[followIdx]!;

    followRepo.writeFile("base-ff.txt", "ff\n");
    const ffSha = followRepo.commit("base ff");
    await prepareIntegrationCheckout(runtime);
    expect(headOf(followRepo, branch)).toBe(ffSha);

    const goalSide = commitOnBranch(
      followRepo,
      branch,
      "goal-side.txt",
      "goal\n",
      "goal side",
    );
    followRepo.writeFile("base-merge.txt", "base\n");
    const baseSide = followRepo.commit("base merge");
    await prepareIntegrationCheckout(runtime);
    expect(parentShas(followRepo, branch)).toEqual([goalSide, baseSide]);

    commitOnBranch(
      followRepo,
      branch,
      "base-clash.txt",
      "goal clash\n",
      "goal clash",
    );
    const integrationBefore = headOf(followRepo, branch);
    followRepo.writeFile("base-clash.txt", "base clash\n");
    followRepo.commit("base clash");

    await expect(prepareIntegrationCheckout(runtime)).rejects.toBeInstanceOf(
      BaseFollowConflictError,
    );
    expect(headOf(followRepo, branch)).toBe(integrationBefore);
    expect(
      followRepo.git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], {
        cwd: runtime.repoPaths[followIdx]!.goalCheckout,
        allowFail: true,
      }).code,
    ).not.toBe(0);

    followRepo.git(["revert", "--no-edit", "HEAD"]);
    await prepareIntegrationCheckout(runtime);
    expect(headOf(followRepo, branch)).not.toBe(integrationBefore);
  });
}
