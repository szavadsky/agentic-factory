import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { initGoal, statusGoal } from "../../src/cli/commands.js";
import { dispatch } from "../../src/cli/dispatch.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { cleanGoal } from "../../src/kernel/clean.js";
import {
  ConfigError,
  loadConfigs,
  repositoryId,
  resolveGoalRepos,
  resolveLaunchTarget,
} from "../../src/kernel/config.js";
import { runGoal } from "../../src/kernel/launch.js";
import { PreflightError, preflight } from "../../src/kernel/preflight.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import { testPriceSource } from "../helpers/price-source.js";
import { validRunConfig } from "../helpers/validate.js";
import {
  buildWorkspaceFixture,
  captureConsoleLog,
  cleanupWorkspaceFixture,
  LAUNCH_CASES,
  scriptTwoRepoGoal,
  writeLayoutFiles,
} from "./multirepo-workspace-launch-helpers.js";

describe("workspace and manifest-repo launches", () => {
  it.each(LAUNCH_CASES)(
    "launches a two-repo goal for $label, logs launch shape, and lands both repos",
    async (spec) => {
      const fixture = buildWorkspaceFixture(spec);
      try {
        const intentFile = path.join(fixture.baseDir, "INTENT.md");
        fs.writeFileSync(intentFile, "# Goal\n\n[[Alpha]] Ship both repos.\n");
        const initRes = await initGoal({
          repo: fixture.launchDir,
          goal: "demo",
          intent: intentFile,
        });
        expect(fs.existsSync(initRes.goalDir)).toBe(true);
        fs.writeFileSync(
          path.join(initRes.goalDir, "class.yaml"),
          "class: bigger\n",
          "utf8",
        );

        const configs = loadConfigs(fixture.launchDir);
        const resolved = resolveGoalRepos(configs, fixture.launchDir, "demo");
        expect(resolved.paths.worktreeRoot).toBe(
          path.join(fixture.worktreeBase, repositoryId(fixture.launchDir)),
        );
        expect(resolved.repoPaths.map((p) => path.resolve(p.repoRoot))).toEqual(
          [path.resolve(fixture.app.dir), path.resolve(fixture.lib.dir)],
        );

        const harness = new FakeHarness({ id: "fake" });
        const promptsSeen: string[] = [];
        scriptTwoRepoGoal(harness, fixture, initRes.goalDir, promptsSeen);

        const { value: result, logs } = await captureConsoleLog(() =>
          runGoal({
            repo: fixture.launchDir,
            goal: "demo",
            harnesses: { fake: harness },
            priceSource: testPriceSource(fixture.baseDir),
            baseGates: false,
          }),
        );

        expect(result.stop).toBe("done");
        expect(result.state.goal).toBe("done");
        expect(logs).toContain(
          `launch shape ${spec.kind} (${spec.backend}) at ${path.resolve(fixture.launchDir)}`,
        );
        expect(
          promptsSeen.some((p) =>
            p.includes("Keep workspace launch rules active."),
          ),
        ).toBe(true);
        expect(
          fixture.app.git(["show", "factory/demo:alpha.txt"]).stdout,
        ).toContain("from ");
        expect(
          fixture.lib.git(["show", "factory/demo:alpha.txt"]).stdout,
        ).toContain("from ");

        if (spec.kind === "workspace" && spec.backend === "grove") {
          expect(
            fixture.app.git(["ls-files", "--", "grove.toml"]).stdout.trim(),
          ).toBe("");
          expect(
            fixture.lib.git(["ls-files", "--", "grove.toml"]).stdout.trim(),
          ).toBe("");
        }

        const status = await statusGoal(fixture.launchDir, "demo");
        expect(status.state.goal).toBe("done");
        const cleaned = await cleanGoal(fixture.launchDir, "demo");
        expect(cleaned.goalDir).toBe(initRes.goalDir);
      } finally {
        cleanupWorkspaceFixture(fixture);
      }
    },
    180_000,
  );

  it("selects primary from layout in workspace kind without carrier rule", () => {
    const fixture = buildWorkspaceFixture({
      label: "primary selection",
      kind: "workspace",
      backend: "repo-xml",
    });
    try {
      fs.writeFileSync(
        path.join(fixture.launchDir, ".factory/repos.xml"),
        [
          "<manifest>",
          '  <project name="app" path="app" />',
          '  <project name="lib" path="lib" primary="true" />',
          "</manifest>",
        ].join("\n"),
        "utf8",
      );
      const target = resolveLaunchTarget(fixture.launchDir);
      expect(target.kind).toBe("workspace");
      const configs = loadConfigs(target);
      const xmlRepos = resolveGoalRepos(configs, target, "demo");
      expect(xmlRepos.paths.repoRoot).toBe(path.resolve(fixture.lib.dir));
      expect(xmlRepos.repoPaths.map((p) => p.repoRoot)).toEqual([
        path.resolve(fixture.lib.dir),
        path.resolve(fixture.app.dir),
      ]);

      fs.writeFileSync(
        path.join(fixture.launchDir, ".factory/repos.xml"),
        [
          "<manifest>",
          '  <project name="app" path="app" primary="true" />',
          '  <project name="lib" path="lib" primary="true" />',
          "</manifest>",
        ].join("\n"),
        "utf8",
      );
      expect(() => resolveGoalRepos(configs, target, "demo")).toThrow(
        ConfigError,
      );

      fs.writeFileSync(
        path.join(fixture.launchDir, ".factory/repo.yaml"),
        yaml.stringify({
          baseBranch: "main",
          gitBackEnd: { name: "grove", layout: ".factory/grove.toml" },
        }),
        "utf8",
      );
      writeLayoutFiles(
        fixture.launchDir,
        ".factory/grove.toml",
        "grove",
        "workspace",
        ["lib", "app"],
      );
      const groveTarget = resolveLaunchTarget(fixture.launchDir);
      expect(groveTarget.kind).toBe("workspace");
      const groveConfigs = loadConfigs(groveTarget);
      const groveRepos = resolveGoalRepos(groveConfigs, groveTarget, "demo");
      expect(groveRepos.paths.repoRoot).toBe(path.resolve(fixture.lib.dir));
    } finally {
      cleanupWorkspaceFixture(fixture);
    }
  });

  it("discovers workspace config from inside the workspace during validate", async () => {
    const fixture = buildWorkspaceFixture({
      label: "validate discovery",
      kind: "workspace",
      backend: "repo-xml",
    });
    try {
      fs.writeFileSync(
        path.join(fixture.launchDir, ".factory/run.yaml"),
        `${validRunConfig()}worktreeRoot: ${JSON.stringify(fixture.worktreeBase)}\nsessions:\n  dir: ${JSON.stringify(fixture.sessionsDir)}\n  keepRuns: 1\n  retention: short\n`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(fixture.launchDir, ".factory/process.yaml"),
        [
          "flows:",
          "  ws-custom:",
          "    steps:",
          "      - id: build",
          "        prompt: implementer",
          "        alias: implementer",
          "",
        ].join("\n"),
        "utf8",
      );
      const runYaml = path.join(fixture.launchDir, ".factory/run.yaml");
      const repoYaml = path.join(fixture.launchDir, ".factory/repo.yaml");
      const procYaml = path.join(fixture.launchDir, ".factory/process.yaml");
      const taskInWs = path.join(
        fixture.launchDir,
        ".factory/artifacts/demo/tasks/alpha.md",
      );
      const taskInChildRepo = path.join(
        fixture.app.dir,
        "nested/tasks/beta.md",
      );
      for (const [file, slug] of [
        [taskInWs, "alpha"],
        [taskInChildRepo, "beta"],
      ] as const) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          [
            "---",
            `slug: ${slug}`,
            `title: ${slug}`,
            "kind: development",
            "flow: ws-custom",
            "deps: []",
            "scope: [src/**]",
            "---",
            "",
            `Done when: ${slug}`,
            "",
          ].join("\n"),
          "utf8",
        );
      }

      const prevErr = console.error;
      const prevLog = console.log;
      const errors: string[] = [];
      console.error = (...args: unknown[]) =>
        errors.push(args.map(String).join(" "));
      console.log = () => {};
      try {
        expect(await dispatch(["validate", repoYaml])).toBe(0);
        expect(await dispatch(["validate", runYaml])).toBe(0);
        expect(await dispatch(["validate", procYaml])).toBe(0);
        expect(await dispatch(["validate", taskInWs])).toBe(0);
        expect(
          await dispatch([
            "validate",
            "--repo",
            fixture.app.dir,
            taskInChildRepo,
          ]),
        ).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        console.error = prevErr;
        console.log = prevLog;
      }
    } finally {
      cleanupWorkspaceFixture(fixture);
    }
  });

  it("reports missing baseBranch per repo with each missing repo named", async () => {
    const fixture = buildWorkspaceFixture({
      label: "missing baseBranch",
      kind: "workspace",
      backend: "repo-xml",
    });
    try {
      fs.writeFileSync(
        path.join(fixture.launchDir, ".factory/repo.yaml"),
        yaml.stringify({
          baseBranch: "trunk",
          gitBackEnd: { name: "repo-xml", layout: ".factory/repos.xml" },
          setup: [],
          gates: [{ id: "ok", command: "true" }],
        }),
        "utf8",
      );
      fixture.app.createBranch("trunk");

      const target = resolveLaunchTarget(fixture.launchDir);
      const configs = loadConfigs(target);
      const { paths, repoPaths } = resolveGoalRepos(configs, target, "demo");
      const store = createArtifactStore(paths, configs.process.taskTypes);
      await store.ensureLayout();
      const harnesses = new Map([["fake", new FakeHarness({ id: "fake" })]]);

      const runPreflight = async () => {
        try {
          await preflight({
            configs,
            target,
            paths,
            repoPaths,
            store,
            harnesses,
            baseGates: false,
          });
          throw new Error("expected PreflightError");
        } catch (err) {
          if (!(err instanceof PreflightError)) throw err;
          return err.findings.map((f) => f.message);
        }
      };

      const oneMissing = await runPreflight();
      expect(oneMissing).toEqual([
        `branch "trunk" does not exist in ${path.resolve(fixture.lib.dir)}`,
      ]);

      fixture.app.git(["branch", "-D", "trunk"]);
      const bothMissing = await runPreflight();
      expect(bothMissing).toEqual([
        `branch "trunk" does not exist in ${path.resolve(fixture.app.dir)}`,
        `branch "trunk" does not exist in ${path.resolve(fixture.lib.dir)}`,
      ]);

      fixture.app.createBranch("trunk");
      fixture.lib.createBranch("trunk");
      const ok = await preflight({
        configs,
        target,
        paths,
        repoPaths,
        store,
        harnesses,
        baseGates: false,
      });
      expect(ok.launchShape).toEqual({
        kind: "workspace",
        backend: "repo-xml",
        root: path.resolve(fixture.launchDir),
        primary: path.resolve(fixture.app.dir),
      });
    } finally {
      cleanupWorkspaceFixture(fixture);
    }
  });
});
