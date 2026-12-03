import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { removeAtFileEnd } from "../setup/tmp-cleanup.js";
import {
  ConfigError,
  gitBackEndByName,
  gitBackEndNames,
  loadConfigs,
  packageRoot,
  repoConfigSchema,
  resolveGoalPaths,
  resolveGoalRepos,
  resolveLaunchTarget,
  resolveRepoManifest,
} from "../../src/kernel/config.js";
import { repoInstances } from "../../src/kernel/launch-setup.js";

const TWO_PROJECTS = `<?xml version="1.0" encoding="UTF-8"?>
<manifest>
  <remote name="origin" fetch="https://example.com/" />
  <default revision="main" remote="origin" />
  <project name="app" path="app" />
  <project name="lib" path="lib" revision="trunk" upstream="main" />
</manifest>
`;

/** A workspace with the manifest repo `app` (whose config selects the backend) and `lib`. */
function workspace(xml: string): { root: string; repoDir: string } {
  const root = makeTmp("factory-manifest-");
  removeAtFileEnd(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, "app");
  fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".factory/repo.yaml"),
    "gitBackEnd:\n  name: repo-xml\n  layout: repos.xml\n",
  );
  fs.writeFileSync(path.join(repoDir, "repos.xml"), xml);
  return { root, repoDir };
}

/** A one-repo checkout with the given repo-layer body. */
function oneRepo(body: string): string {
  const repoDir = makeTmp("factory-one-repo-");
  removeAtFileEnd(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".factory/repo.yaml"), body);
  return repoDir;
}

/** The findings a config throws with, or [] when it loads. */
function configFindings(repoDir: string) {
  try {
    loadConfigs(repoDir);
    return [];
  } catch (err) {
    if (err instanceof ConfigError) return err.findings;
    throw err;
  }
}

describe("repo manifest", () => {
  it("resolves a project per checkout with its revision", () => {
    const { repoDir } = workspace(TWO_PROJECTS);
    const manifest = resolveRepoManifest(
      path.join(repoDir, "repos.xml"),
      repoDir,
    );
    expect(manifest.workspaceRoot).toBe(path.dirname(repoDir));
    expect(
      manifest.projects.map((project) => [
        project.name,
        project.root,
        project.revision,
      ]),
    ).toEqual([
      ["app", repoDir, "main"],
      ["lib", path.join(path.dirname(repoDir), "lib"), "trunk"],
    ]);
  });

  it("refuses a manifest that does not name the manifest repo", () => {
    const { repoDir } = workspace(
      `<manifest><project name="lib" path="lib" /></manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoDir, "repos.xml"), repoDir),
    ).toThrow(ConfigError);
    expect(() =>
      resolveRepoManifest(path.join(repoDir, "repos.xml"), repoDir),
    ).toThrow(/no <project> names the manifest repo/);
  });

  it("refuses a project path outside the workspace", () => {
    const { repoDir } = workspace(
      `<manifest>
         <project name="app" path="app" />
         <project name="lib" path="../lib" />
       </manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoDir, "repos.xml"), repoDir),
    ).toThrow(/project path must be workspace-relative/);
  });

  it("refuses an element outside the parsed subset", () => {
    const { repoDir } = workspace(
      `<manifest>
         <include name="extra.xml" />
         <project name="app" path="app" />
       </manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoDir, "repos.xml"), repoDir),
    ).toThrow(/include/);
  });

  it("refuses an attribute outside the parsed subset", () => {
    const { repoDir } = workspace(
      `<manifest><project name="app" path="app" groups="default" /></manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoDir, "repos.xml"), repoDir),
    ).toThrow(/groups/);
  });

  it("refuses malformed XML with a parse finding naming the file", () => {
    const { repoDir } = workspace(
      `<manifest><project name="app" path="app"></manifest>`,
    );
    const manifestFile = path.join(repoDir, "repos.xml");
    let caught: unknown;
    try {
      resolveRepoManifest(manifestFile, repoDir);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).findings).toHaveLength(1);
    expect((caught as ConfigError).findings).toContainEqual(
      expect.objectContaining({
        file: path.resolve(manifestFile),
        key: "(xml)",
      }),
    );
  });

  it("falls back to repo kind when a git launch repo's manifest is malformed", () => {
    const { repoDir } = workspace(
      `<manifest><project name="app" path="app"></manifest>`,
    );
    fs.mkdirSync(path.join(repoDir, ".git"));
    expect(resolveLaunchTarget(repoDir)).toMatchObject({
      kind: "repo",
      root: path.resolve(repoDir),
    });
  });

  it("refuses a layout the repo config names but the tree lacks", () => {
    const { repoDir } = workspace(TWO_PROJECTS);
    fs.rmSync(path.join(repoDir, "repos.xml"));
    expect(configFindings(repoDir)).toContainEqual(
      expect.objectContaining({
        key: "gitBackEnd",
        message: "git backend layout not found: repos.xml",
      }),
    );
  });
});

describe("git back end selection", () => {
  it("registers every backend with the doc the prompt note links", () => {
    for (const name of gitBackEndNames) {
      const backend = gitBackEndByName(name);
      expect(backend?.name).toBe(name);
      expect(fs.existsSync(backend?.docPath ?? "")).toBe(true);
    }
    expect(gitBackEndByName("repo-xml")?.docPath).toBe(
      path.join(packageRoot, "docs/multirepo/repo-xml.md"),
    );
    expect(gitBackEndByName("unknown")).toBeUndefined();
  });

  it("accepts a backend and rejects the retired manifest key", () => {
    expect(
      repoConfigSchema.safeParse({
        gitBackEnd: { name: "repo-xml", layout: "repos.xml" },
      }).success,
    ).toBe(true);
    expect(repoConfigSchema.safeParse({ gitBackEnd: "git" }).success).toBe(
      true,
    );
    const stale = repoConfigSchema.safeParse({ manifest: "repos.xml" });
    expect(stale.success).toBe(false);
    if (stale.success) return;
    expect(stale.error.issues.map((issue) => issue.message)).toContainEqual(
      expect.stringMatching(/gitBackEnd/),
    );
  });

  it("rejects an unknown backend name and a layout outside the tree", () => {
    expect(
      repoConfigSchema.safeParse({
        gitBackEnd: { name: "unknown", layout: "repos.xml" },
      }).success,
    ).toBe(false);
    expect(
      repoConfigSchema.safeParse({
        gitBackEnd: { name: "repo-xml", layout: "../repos.xml" },
      }).success,
    ).toBe(false);
  });

  it("names gitBackEnd when a config still sets manifest", () => {
    const repoDir = oneRepo("manifest: repos.xml\n");
    expect(configFindings(repoDir)).toContainEqual(
      expect.objectContaining({
        key: "manifest",
        message: expect.stringMatching(/gitBackEnd/),
      }),
    );
  });

  it("treats gitBackEnd: git as the one-repo project", () => {
    const repoDir = oneRepo("gitBackEnd: git\n");
    const configs = loadConfigs(repoDir);
    const paths = resolveGoalPaths(configs, repoDir, "demo");
    expect(configs.repo.gitBackEnd).toBe("git");
    expect(resolveGoalRepos(configs, repoDir, "demo")).toEqual({
      paths,
      repoPaths: [paths],
    });
  });

  it("orders the backend's repos with the primary first", () => {
    const { repoDir } = workspace(
      `<manifest>
         <project name="lib" path="lib" />
         <project name="app" path="app" />
       </manifest>`,
    );
    const backend = gitBackEndByName("repo-xml");
    if (backend === undefined) throw new Error("repo-xml is not registered");
    expect(
      backend.resolveRepos(repoDir, "repos.xml").map((repo) => repo.name),
    ).toEqual(["app", "lib"]);
    const configs = loadConfigs(repoDir);
    expect(
      resolveGoalRepos(configs, repoDir, "demo").repoPaths.map(
        (entry) => entry.repoRoot,
      ),
    ).toEqual([repoDir, path.join(path.dirname(repoDir), "lib")]);
  });

  it("refuses a name the registry does not know", () => {
    const repoDir = oneRepo(
      "gitBackEnd:\n  name: unknown\n  layout: repos.xml\n",
    );
    fs.writeFileSync(path.join(repoDir, "repos.xml"), "<manifest />");
    expect(configFindings(repoDir)).toContainEqual(
      expect.objectContaining({
        key: "gitBackEnd.name",
        message: expect.stringMatching(/repo-xml/),
      }),
    );
  });

  it("refuses the retired grove backend with an error naming repo-xml", () => {
    const retired = repoConfigSchema.safeParse({
      gitBackEnd: { name: "grove", layout: "grove.toml" },
    });
    expect(retired.success).toBe(false);
    if (!retired.success) {
      expect(retired.error.issues.map((issue) => issue.message)).toContainEqual(
        expect.stringMatching(/grove.*repo-xml/),
      );
    }

    const repoDir = oneRepo(
      "gitBackEnd:\n  name: grove\n  layout: grove.toml\n",
    );
    expect(configFindings(repoDir)).toContainEqual(
      expect.objectContaining({
        key: "gitBackEnd.name",
        message: expect.stringMatching(/grove.*repo-xml/),
      }),
    );
  });
});

describe("goal repo set", () => {
  it("gives every project repo the same factory branch and its own checkout", () => {
    const { repoDir } = workspace(TWO_PROJECTS);
    const configs = loadConfigs(repoDir);
    const paths = resolveGoalPaths(configs, repoDir, "demo");
    const set = resolveGoalRepos(configs, repoDir, "demo");
    expect(set.paths).toEqual(paths);
    expect(set.repoPaths).toHaveLength(2);
    expect(set.repoPaths[0]).toBe(set.paths);
    expect(set.repoPaths.map((entry) => entry.integrationBranch)).toEqual([
      "factory/demo",
      "factory/demo",
    ]);
    expect(set.repoPaths.map((entry) => entry.repoRoot)).toEqual([
      repoDir,
      path.join(path.dirname(repoDir), "lib"),
    ]);
    expect(new Set(set.repoPaths.map((entry) => entry.goalCheckout)).size).toBe(
      2,
    );
    expect(set.repoPaths.map((entry) => entry.goalCheckout)).toEqual(
      set.repoPaths.map((entry) => path.join(entry.worktreeRoot, "demo")),
    );
    // The goal is single-homed: artifacts and sessions stay in the primary repo.
    for (const entry of set.repoPaths) {
      expect(entry.goalDir).toBe(paths.goalDir);
      expect(entry.artifacts).toEqual(paths.artifacts);
      expect(entry.sessionsDir).toBe(paths.sessionsDir);
    }
  });

  it("builds one repo instance per project, primary repo first", () => {
    const { repoDir } = workspace(TWO_PROJECTS);
    const configs = loadConfigs(repoDir);
    const set = resolveGoalRepos(configs, repoDir, "demo");
    const instances = repoInstances(set.repoPaths, {
      name: "Factory Bot",
      email: "bot@example.com",
    });
    const sibling = path.join(path.dirname(repoDir), "lib");
    expect(instances.map((instance) => instance.mainRoot)).toEqual([
      repoDir,
      sibling,
    ]);
    expect(instances.map((instance) => instance.worktreeRoot)).toEqual(
      set.repoPaths.map((entry) => entry.worktreeRoot),
    );
  });

  it("reproduces the single-repo goal paths with a one-project layout", () => {
    const { repoDir } = workspace(
      `<manifest><project name="app" path="app" /></manifest>`,
    );
    const configs = loadConfigs(repoDir);
    const set = resolveGoalRepos(configs, repoDir, "demo");
    expect(set.repoPaths).toEqual([resolveGoalPaths(configs, repoDir, "demo")]);
  });

  it("treats a config without a gitBackEnd as the one-repo project", () => {
    const repoDir = makeTmp("factory-one-repo-");
    removeAtFileEnd(() => fs.rmSync(repoDir, { recursive: true, force: true }));
    const configs = loadConfigs(repoDir);
    const paths = resolveGoalPaths(configs, repoDir, "demo");
    expect(resolveGoalRepos(configs, repoDir, "demo")).toEqual({
      paths,
      repoPaths: [paths],
    });
  });
});
