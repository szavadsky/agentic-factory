import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { initGoal } from "../../src/cli/commands.js";
import { type CliDeps, dispatch } from "../../src/cli/dispatch.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { cleanGoal } from "../../src/kernel/clean.js";
import {
  loadConfigs,
  resolveArtifactRoot,
  resolveGoalRepos,
  resolveRoots,
} from "../../src/kernel/config.js";
import { runGoal } from "../../src/kernel/launch.js";
import {
  nonModelFindings,
  PreflightError,
  preflight,
} from "../../src/kernel/preflight.js";
import { dryRunPrompts } from "../../src/kernel/prompt-dry-run.js";
import type { GoalStats } from "../../src/kernel/stats-types.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";
import { DEFAULT_RUN_YAML } from "./e2e-helpers.js";
import {
  assertGroveAvailable,
  cleanupProbe,
  makeProbe,
} from "./multirepo-landing-helpers.js";
import {
  captureConsoleLog,
  scriptTwoRepoGoal,
  type WorkspaceFixture,
  writeLayoutFiles,
} from "./multirepo-workspace-launch-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

interface DefaultMultiRepoFixture {
  baseDir: string;
  wsDir: string;
  launchDir: string;
  app: TmpRepo;
  lib: TmpRepo;
}

function buildDefaultMultiRepo(
  kind: "repo" | "workspace",
): DefaultMultiRepoFixture {
  const baseDir = makeTmp(`factory-mr-sep-${kind}-`);
  const wsDir = path.join(baseDir, "ws");
  fs.mkdirSync(wsDir, { recursive: true });
  const app = createTmpRepo({ dir: path.join(wsDir, "app") });
  const lib = createTmpRepo({ dir: path.join(wsDir, "lib") });
  const launchDir = kind === "workspace" ? wsDir : app.dir;
  const layoutRel = kind === "workspace" ? ".factory/repos.xml" : "repos.xml";

  fs.mkdirSync(path.join(launchDir, ".factory"), { recursive: true });
  fs.writeFileSync(
    path.join(launchDir, ".factory/repo.yaml"),
    yaml.stringify({
      baseBranch: "main",
      gitBackEnd: { name: "repo-xml", layout: layoutRel },
      setup: [],
      gates: [{ id: "ok", command: "true" }],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(launchDir, ".factory/run.yaml"),
    DEFAULT_RUN_YAML.replace("iterations: 1", "iterations: 2"),
    "utf8",
  );
  writeLayoutFiles(launchDir, layoutRel, "repo-xml", kind, ["app", "lib"]);
  if (kind === "repo") {
    app.commit("factory config and layout");
  }
  return { baseDir, wsDir, launchDir, app, lib };
}

function cleanupFixture(fixture: DefaultMultiRepoFixture): void {
  const worktreesBase = path.resolve(
    fixture.launchDir,
    "..",
    ".factory-worktrees",
    path.basename(fixture.launchDir),
  );
  cleanupFlowRepo(fixture.app);
  cleanupFlowRepo(fixture.lib);
  fs.rmSync(worktreesBase, { recursive: true, force: true });
  fs.rmSync(fixture.baseDir, { recursive: true, force: true });
}

async function runCli(
  args: string[],
  deps: CliDeps = {},
): Promise<{ code: number; out: string; err: string }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) =>
    errors.push(parts.map(String).join(" "));
  try {
    const code = await dispatch(args, deps);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe("multi-repo separate state", () => {
  it.each(["repo", "workspace"] as const)(
    "keeps goal state outside every checkout for default %s config and discovers it in clean and stats",
    async (kind) => {
      const fixture = buildDefaultMultiRepo(kind);
      const priceDir = makeProbe("factory-mr-prices-");
      try {
        const configs = loadConfigs(fixture.launchDir);
        const roots = resolveRoots(configs, fixture.launchDir);
        const expectedArtifactsRoot = path.join(
          roots.worktreeRoot,
          "artifacts",
        );
        expect(resolveArtifactRoot(configs, fixture.launchDir)).toBe(
          expectedArtifactsRoot,
        );

        const intentFile = path.join(fixture.baseDir, "INTENT.md");
        fs.writeFileSync(
          intentFile,
          "# Goal\n\n[[Alpha]] Ship both repos.\n",
          "utf8",
        );
        const initRes = await initGoal({
          repo: fixture.launchDir,
          goal: "demo",
          intent: intentFile,
        });
        expect(initRes.goalDir).toBe(path.join(expectedArtifactsRoot, "demo"));
        expect(fs.existsSync(initRes.goalDir)).toBe(true);
        fs.writeFileSync(
          path.join(initRes.goalDir, "class.yaml"),
          "class: bigger\n",
          "utf8",
        );

        const dryRenders = dryRunPrompts(configs, fixture.launchDir);
        const architectDry = dryRenders.find((r) => r.name === "architect");
        expect(architectDry?.text).toContain(expectedArtifactsRoot);

        const harness = new FakeHarness({ id: "fake" });
        const promptsSeen: string[] = [];
        const wsFixture: WorkspaceFixture = {
          baseDir: fixture.baseDir,
          launchDir: fixture.launchDir,
          app: fixture.app,
          lib: fixture.lib,
          sessionsDir: roots.sessionsDir,
          worktreeBase: path.dirname(roots.worktreeRoot),
        };
        scriptTwoRepoGoal(harness, wsFixture, initRes.goalDir, promptsSeen);

        const { value: result } = await captureConsoleLog(() =>
          runGoal({
            repo: fixture.launchDir,
            goal: "demo",
            harnesses: { fake: harness },
            priceSource: testPriceSource(priceDir.dir),
            baseGates: false,
          }),
        );

        expect(result.stop).toBe("done");
        expect(result.state.goal).toBe("done");
        expect(
          fixture.app.git(["show", "factory/demo:alpha.txt"]).stdout,
        ).toContain("from ");
        expect(
          fixture.lib.git(["show", "factory/demo:alpha.txt"]).stdout,
        ).toContain("from ");

        // Every repo checkout stays clean and holds no goal files.
        for (const repo of [fixture.app, fixture.lib]) {
          expect(repo.git(["status", "--porcelain"]).stdout).toBe("");
          expect(fs.existsSync(path.join(repo.dir, ".factory/artifacts"))).toBe(
            false,
          );
          expect(fs.existsSync(path.join(repo.dir, ".records"))).toBe(false);
          expect(fs.existsSync(path.join(repo.dir, ".sessions"))).toBe(false);
        }
        expect(
          fs.existsSync(path.join(fixture.launchDir, ".factory/artifacts")),
        ).toBe(false);

        const statsAll = await runCli(
          ["stats", "--repo", fixture.launchDir, "--json"],
          { priceSource: testPriceSource(priceDir.dir) },
        );
        expect(statsAll.code).toBe(0);
        expect(statsAll.err).toBe("");
        const rows = JSON.parse(statsAll.out) as GoalStats[];
        expect(rows.map((r) => r.goal)).toEqual(["demo"]);
        expect(rows[0]!.status).toBe("done");
        expect(rows[0]!.turns).toBeGreaterThan(0);

        const statsOne = await runCli(
          ["stats", "--repo", fixture.launchDir, "--goal", "demo", "--json"],
          { priceSource: testPriceSource(priceDir.dir) },
        );
        expect(statsOne.code).toBe(0);
        expect((JSON.parse(statsOne.out) as GoalStats[])[0]!.goal).toBe("demo");

        const cleanedCli = await runCli([
          "clean",
          "--repo",
          fixture.launchDir,
          "--goal",
          "demo",
        ]);
        expect(cleanedCli.code).toBe(0);
        expect(cleanedCli.err).toBe("");
        expect(cleanedCli.out).toContain(initRes.goalDir);

        const cleaned = await cleanGoal(fixture.launchDir, "demo");
        expect(cleaned.goalDir).toBe(initRes.goalDir);
      } finally {
        cleanupProbe(priceDir);
        cleanupFixture(fixture);
      }
    },
    180_000,
  );

  it("refuses artifacts.backend: same-repo with a multi-repo gitBackEnd in preflight, validate, and runGoal", async () => {
    const fixture = buildDefaultMultiRepo("repo");
    const priceDir = makeProbe("factory-mr-same-repo-");
    try {
      fixture.app.writeFile(
        ".factory/repo.yaml",
        yaml.stringify({
          baseBranch: "main",
          artifacts: { backend: "same-repo" },
          gitBackEnd: { name: "repo-xml", layout: "repos.xml" },
          setup: [],
          gates: [{ id: "ok", command: "true" }],
        }),
      );
      fixture.app.commit("same-repo with repo-xml");

      const configs = loadConfigs(fixture.launchDir);
      const { paths, repoPaths } = resolveGoalRepos(
        configs,
        fixture.launchDir,
        "demo",
      );
      const store = createArtifactStore(paths, configs.process.taskTypes);
      const harnesses = new Map([["fake", new FakeHarness({ id: "fake" })]]);

      const check = await nonModelFindings({
        configs,
        files: configs.files!,
        roots: paths,
        repoRoots: repoPaths.slice(1),
        store,
      });
      expect(check.findings).toContainEqual(
        expect.objectContaining({
          file: path.join(fixture.launchDir, ".factory/repo.yaml"),
          key: "artifacts.backend",
          message: expect.stringMatching(/primary/i),
        }),
      );
      const msg = check.findings.find(
        (f) => f.key === "artifacts.backend",
      )!.message;
      expect(msg).toMatch(/landing/i);
      expect(msg).toMatch(/primary/i);

      try {
        await preflight({
          configs,
          paths,
          repoPaths,
          store,
          harnesses,
          baseGates: false,
        });
        throw new Error("expected PreflightError");
      } catch (err) {
        expect(err).toBeInstanceOf(PreflightError);
        const pf = err as PreflightError;
        expect(pf.findings).toContainEqual(
          expect.objectContaining({
            key: "artifacts.backend",
            message: expect.stringMatching(/primary/i),
          }),
        );
      }

      const validateOut = await runCli([
        "validate",
        path.join(fixture.launchDir, ".factory/repo.yaml"),
      ]);
      expect(validateOut.code).toBe(1);
      expect(validateOut.err).toContain("artifacts.backend");
      expect(validateOut.err).toMatch(/primary/i);

      await expect(
        runGoal({
          repo: fixture.launchDir,
          goal: "demo",
          harnesses: { fake: new FakeHarness({ id: "fake" }) },
          priceSource: testPriceSource(priceDir.dir),
          baseGates: false,
        }),
      ).rejects.toBeInstanceOf(PreflightError);

      expect(
        fs.existsSync(path.join(fixture.app.dir, ".factory/artifacts")),
      ).toBe(false);
      expect(fixture.app.git(["status", "--porcelain"]).stdout).toBe("");
    } finally {
      cleanupProbe(priceDir);
      cleanupFixture(fixture);
    }
  });

  it("refuses artifacts.backend: same-repo with grove gitBackEnd as well", async () => {
    assertGroveAvailable();
    const fixture = buildDefaultMultiRepo("workspace");
    try {
      writeLayoutFiles(
        fixture.launchDir,
        ".factory/grove.toml",
        "grove",
        "workspace",
        ["app", "lib"],
      );
      fs.writeFileSync(
        path.join(fixture.launchDir, ".factory/repo.yaml"),
        yaml.stringify({
          baseBranch: "main",
          artifacts: { backend: "same-repo" },
          gitBackEnd: { name: "grove", layout: ".factory/grove.toml" },
          setup: [],
          gates: [{ id: "ok", command: "true" }],
        }),
        "utf8",
      );

      const configs = loadConfigs(fixture.launchDir);
      const check = await nonModelFindings({
        configs,
        files: configs.files!,
      });
      expect(check.findings).toContainEqual(
        expect.objectContaining({
          key: "artifacts.backend",
          message: expect.stringMatching(/primary.*landing|landing.*primary/i),
        }),
      );
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("respects explicit folder root overrides while defaulting unconfigured folder and git-repo to <worktreeRoot>/artifacts", () => {
    const fixture = buildDefaultMultiRepo("repo");
    try {
      const explicitOutside = path.join(fixture.baseDir, "custom-artifacts");
      fixture.app.writeFile(
        ".factory/repo.yaml",
        yaml.stringify({
          baseBranch: "main",
          artifacts: { backend: "folder", root: explicitOutside },
          gitBackEnd: { name: "repo-xml", layout: "repos.xml" },
        }),
      );
      let configs = loadConfigs(fixture.launchDir);
      expect(resolveArtifactRoot(configs, fixture.launchDir)).toBe(
        explicitOutside,
      );

      fixture.app.writeFile(
        ".factory/repo.yaml",
        yaml.stringify({
          baseBranch: "main",
          artifacts: { backend: "folder" },
          gitBackEnd: { name: "repo-xml", layout: "repos.xml" },
        }),
      );
      configs = loadConfigs(fixture.launchDir);
      const roots = resolveRoots(configs, fixture.launchDir);
      expect(resolveArtifactRoot(configs, fixture.launchDir)).toBe(
        path.join(roots.worktreeRoot, "artifacts"),
      );
    } finally {
      cleanupFixture(fixture);
    }
  });
});
