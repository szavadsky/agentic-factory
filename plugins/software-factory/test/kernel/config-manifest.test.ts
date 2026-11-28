import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
function workspace(xml: string): { root: string; repoRoot: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-manifest-"));
  removeAtFileEnd(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, "app");
  fs.mkdirSync(path.join(repoRoot, ".factory"), { recursive: true });
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, ".factory/repo.yaml"),
    "manifest: repos.xml\n",
  );
  fs.writeFileSync(path.join(repoRoot, "repos.xml"), xml);
  return { root, repoRoot };
}

describe("repo manifest", () => {
  it("resolves a project per checkout with its revision", () => {
    const { repoRoot } = workspace(TWO_PROJECTS);
    const manifest = resolveRepoManifest(
      path.join(repoRoot, "repos.xml"),
      repoRoot,
    );
    expect(manifest.workspaceRoot).toBe(path.dirname(repoRoot));
    expect(
      manifest.projects.map((project) => [
        project.name,
        project.root,
        project.revision,
      ]),
    ).toEqual([
      ["app", repoRoot, "main"],
      ["lib", path.join(path.dirname(repoRoot), "lib"), "trunk"],
    ]);
  });

  it("refuses a manifest that does not name the manifest repo", () => {
    const { repoRoot } = workspace(
      `<manifest><project name="lib" path="lib" /></manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoRoot, "repos.xml"), repoRoot),
    ).toThrow(ConfigError);
    expect(() =>
      resolveRepoManifest(path.join(repoRoot, "repos.xml"), repoRoot),
    ).toThrow(/no <project> names the manifest repo/);
  });

  it("refuses a project path outside the workspace", () => {
    const { repoRoot } = workspace(
      `<manifest>
         <project name="app" path="app" />
         <project name="lib" path="../lib" />
       </manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoRoot, "repos.xml"), repoRoot),
    ).toThrow(/project path must be workspace-relative/);
  });

  it("refuses an element outside the parsed subset", () => {
    const { repoRoot } = workspace(
      `<manifest>
         <include name="extra.xml" />
         <project name="app" path="app" />
       </manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoRoot, "repos.xml"), repoRoot),
    ).toThrow(/include/);
  });

  it("refuses an attribute outside the parsed subset", () => {
    const { repoRoot } = workspace(
      `<manifest><project name="app" path="app" groups="default" /></manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoRoot, "repos.xml"), repoRoot),
    ).toThrow(/groups/);
  });

  it("refuses malformed XML with the file named", () => {
    const { repoRoot } = workspace(
      `<manifest><project name="app" path="app"></manifest>`,
    );
    expect(() =>
      resolveRepoManifest(path.join(repoRoot, "repos.xml"), repoRoot),
    ).toThrow(/repos\.xml/);
  });

  it("refuses a manifest the repo config names but the tree lacks", () => {
    const { repoRoot } = workspace(TWO_PROJECTS);
    fs.rmSync(path.join(repoRoot, "repos.xml"));
    expect(() => loadConfigs(repoRoot)).toThrow(
      /repo manifest not found: repos\.xml/,
    );
  });
});

describe("goal repo set", () => {
  it("gives every project repo the same factory branch and its own checkout", () => {
    const { repoRoot } = workspace(TWO_PROJECTS);
    const configs = loadConfigs(repoRoot);
    const paths = resolveGoalPaths(configs, repoRoot, "demo");
    const set = resolveGoalRepos(configs, repoRoot, "demo");
    expect(set.paths).toEqual(paths);
    expect(set.repoPaths).toHaveLength(2);
    expect(set.repoPaths[0]).toBe(set.paths);
    expect(set.repoPaths.map((entry) => entry.integrationBranch)).toEqual([
      "factory/demo",
      "factory/demo",
    ]);
    expect(set.repoPaths.map((entry) => entry.repoRoot)).toEqual([
      repoRoot,
      path.join(path.dirname(repoRoot), "lib"),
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
    const { repoRoot } = workspace(TWO_PROJECTS);
    const configs = loadConfigs(repoRoot);
    const set = resolveGoalRepos(configs, repoRoot, "demo");
    const instances = repoInstances(set.repoPaths, {
      name: "Factory Bot",
      email: "bot@example.com",
    });
    const sibling = path.join(path.dirname(repoRoot), "lib");
    expect(instances.map((instance) => instance.mainRoot)).toEqual([
      repoRoot,
      sibling,
    ]);
    expect(instances.map((instance) => instance.worktreeRoot)).toEqual(
      set.repoPaths.map((entry) => entry.worktreeRoot),
    );
  });

  it("reproduces the single-repo goal paths with a one-project manifest", () => {
    const { repoRoot } = workspace(
      `<manifest><project name="app" path="app" /></manifest>`,
    );
    const configs = loadConfigs(repoRoot);
    const set = resolveGoalRepos(configs, repoRoot, "demo");
    expect(set.repoPaths).toEqual([
      resolveGoalPaths(configs, repoRoot, "demo"),
    ]);
  });

  it("treats a config without a manifest as the one-repo project", () => {
    const repoRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "factory-one-repo-"),
    );
    removeAtFileEnd(() =>
      fs.rmSync(repoRoot, { recursive: true, force: true }),
    );
    const configs = loadConfigs(repoRoot);
    const paths = resolveGoalPaths(configs, repoRoot, "demo");
    expect(resolveGoalRepos(configs, repoRoot, "demo")).toEqual({
      paths,
      repoPaths: [paths],
    });
  });
});
