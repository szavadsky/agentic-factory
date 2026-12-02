/** The registered multi-repo backends and the repo set each layout resolves to. */

import path from "node:path";
import {
  createGroveTaskTree,
  listGroveTaskTrees,
  removeGroveTaskTree,
  resolveGroveRepos,
} from "../backends/grove.js";
import {
  createRepoXmlTaskTree,
  listRepoXmlTaskTrees,
  removeRepoXmlTaskTree,
} from "../backends/repo-xml.js";
import type {
  GitBackEnd,
  GitBackEndRepo,
  LaunchTarget,
  ManifestProject,
  RepoConfig,
} from "../types.js";
import { repoTarget, resolveLayoutFile } from "./load.js";
import { resolveRepoManifest } from "./manifest.js";
import { packageRoot } from "./repo-schema.js";

/** The repos with the checkout named by `primaryRoot` moved to the front. */
function primaryFirst(
  projects: readonly ManifestProject[],
  primaryRoot: string,
): readonly GitBackEndRepo[] {
  const primary = path.resolve(primaryRoot);
  return [
    ...projects.filter((project) => project.root === primary),
    ...projects.filter((project) => project.root !== primary),
  ];
}

/** The repo XML manifest backend: projects are checkouts beside the manifest repo, or under a workspace. */
const repoXml: GitBackEnd = {
  name: "repo-xml",
  docPath: path.join(packageRoot, "docs/multirepo/repo-xml.md"),
  resolveRepos(targetOrRoot: LaunchTarget | string, layoutPath: string) {
    const target =
      typeof targetOrRoot === "string"
        ? repoTarget(targetOrRoot)
        : targetOrRoot;
    const manifest = resolveRepoManifest(
      resolveLayoutFile(target, layoutPath),
      target,
    );
    const primary =
      target.kind === "repo"
        ? target.root
        : (manifest.projects.find((project) => project.primary)?.root ??
          manifest.projects[0]!.root);
    return primaryFirst(manifest.projects, primary);
  },
  createTaskTree: createRepoXmlTaskTree,
  listTaskTrees: listRepoXmlTaskTrees,
  removeTaskTree: removeRepoXmlTaskTree,
};

/** Grove's task trees are `gw` workspaces cut from the project's preset layout. */
const grove: GitBackEnd = {
  name: "grove",
  docPath: path.join(packageRoot, "docs/multirepo/grove.md"),
  resolveRepos: resolveGroveRepos,
  createTaskTree: createGroveTaskTree,
  listTaskTrees: listGroveTaskTrees,
  removeTaskTree: removeGroveTaskTree,
};

const backends = new Map<string, GitBackEnd>([
  [repoXml.name, repoXml],
  [grove.name, grove],
]);

/** The backend a `gitBackEnd.name` selects, or undefined for an unknown name. */
export function gitBackEndByName(name: string): GitBackEnd | undefined {
  return backends.get(name);
}

/**
 * The backend a repo config selects for its layout and task trees, or
 * undefined for a plain one-repo project. Config validation admits only
 * registered names, so an unknown one is a programming error here.
 */
export function gitBackEndFor(
  selection: RepoConfig["gitBackEnd"],
): GitBackEnd | undefined {
  if (selection === undefined || selection === "git") return undefined;
  const backend = gitBackEndByName(selection.name);
  if (backend === undefined)
    throw new Error(`unknown git backend "${selection.name}"`);
  return backend;
}
