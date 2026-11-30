import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { removeAtFileEnd } from "../setup/tmp-cleanup.js";
import {
  ConfigError,
  loadConfigs,
  resolveGoalPaths,
  resolveGoalRepos,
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

/** A workspace with the manifest repo `app` (whose config names the manifest) and `lib`. */
function workspace(xml: string): { root: string; repoDir: string } {
  const root = makeTmp("factory-manifest-");
  removeAtFileEnd(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoDir = path.join(root, "app");
  fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".factory/repo.yaml"),
    "manifest: repos.xml\n",
  );
  fs.writeFileSync(path.join(repoDir, "repos.xml"), xml);
  return { root, repoDir };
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

  it("refuses malformed XML with the file named", () => {
    const { repoDir } = workspace(
      `<manifest><project name="app" path="app"></manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoDir, "repos.xml"), repoDir),
    ).toThrow(/repos\.xml/);
  });

  it("refuses a manifest the repo config names but the tree lacks", () => {
    const { repoDir } = workspace(TWO_PROJECTS);
    fs.rmSync(path.join(repoDir, "repos.xml"));
    expect(() => loadConfigs(repoDir)).toThrow(
      /repo manifest not found: repos\.xml/,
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
    // The goal is single-homed: artifacts and sessions stay in the manifest repo.
    for (const entry of set.repoPaths) {
      expect(entry.goalDir).toBe(paths.goalDir);
      expect(entry.artifacts).toEqual(paths.artifacts);
      expect(entry.sessionsDir).toBe(paths.sessionsDir);
    }
  });

  it("builds one repo instance per project, manifest repo first", () => {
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

  it("reproduces the single-repo goal paths with a one-project manifest", () => {
    const { repoDir } = workspace(
      `<manifest><project name="app" path="app" /></manifest>`,
    );
    const configs = loadConfigs(repoDir);
    const set = resolveGoalRepos(configs, repoDir, "demo");
    expect(set.repoPaths).toEqual([resolveGoalPaths(configs, repoDir, "demo")]);
  });

  it("treats a config without a manifest as the one-repo project", () => {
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
