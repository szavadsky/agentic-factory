/** The pack's shallow code map: grouping, roots, scope line and test-path check. */

import { hostOs } from "../../core/os/index.js";
import type { CodeScope } from "./types.js";

/**
 * A package with at least this many files is one unhelpful row, so the index
 * shows its subdirectories instead.
 */
const PACKAGE_SPLIT_MIN_FILES = 20;

interface CodeMapEntry {
  count: number;
  directory: boolean;
}

/**
 * Groups repository-relative paths into a shallow index. A directory keeps
 * its trailing slash and file count; a file is its bare path, so a slash
 * alone tells the two apart. The architect gets shapes and paths, never file
 * bodies; scouting reads them. Every group is kept: the pack preparer decides
 * what the index shows.
 */
export function shallowCodeMap(paths: string[]): string[] {
  const os = hostOs();
  const clean = paths
    .map((raw) => os.repoPath(raw))
    .filter((path) => {
      if (!path) return false;
      const top = os.repoPathParts(path)[0];
      return top !== "node_modules" && top !== ".git";
    });

  const packageCounts = new Map<string, number>();
  for (const path of clean) {
    const parts = os.repoPathParts(path);
    if (parts.length < 3) continue;
    const pkg = os.joinRepoPath(...parts.slice(0, 2));
    packageCounts.set(pkg, (packageCounts.get(pkg) ?? 0) + 1);
  }

  const entries = new Map<string, CodeMapEntry>();
  const count = (label: string, directory: boolean): void => {
    const entry = entries.get(label) ?? { count: 0, directory };
    entry.count += 1;
    entries.set(label, entry);
  };
  for (const path of clean) {
    const parts = os.repoPathParts(path);
    if (parts.length === 1) {
      count("(root)", true);
      continue;
    }
    const pkg = os.joinRepoPath(...parts.slice(0, 2));
    const split =
      parts.length > 2 &&
      (packageCounts.get(pkg) ?? 0) >= PACKAGE_SPLIT_MIN_FILES;
    const depth = split ? 3 : 2;
    if (parts.length <= depth) {
      count(path, false);
    } else {
      count(`${os.joinRepoPath(...parts.slice(0, depth))}/`, true);
    }
  }
  return [...entries.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([label, entry]) =>
      entry.directory
        ? `${label} — ${entry.count} file${entry.count === 1 ? "" : "s"}`
        : label,
    );
}
const TEST_PATH = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[^/]+$/;

/** True for a path that is a test file by directory or name. */
export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/**
 * The top-level directories the code map names; a root-level file or the
 * `(root)` group is not a root, so loose root files stay out of the scope.
 */
export function codeMapRoots(codeMap: readonly string[]): string[] {
  const roots = new Set<string>();
  for (const entry of codeMap) {
    const slash = entry.indexOf("/");
    if (slash > 0) roots.add(entry.slice(0, slash));
  }
  return [...roots].sort();
}

/** The scope line: files and lines per kind under the roots, then open and total plan tasks. */
export function formatScope(
  scope: CodeScope,
  openTasks: number,
  totalTasks: number,
): string {
  const kind = (label: string, files: number, lines: number): string =>
    `${files} ${label} file${files === 1 ? "" : "s"} (${lines} lines)`;
  return `Scope: ${kind("source", scope.sourceFiles, scope.sourceLines)}, ${kind("test", scope.testFiles, scope.testLines)} under ${scope.roots.map((root) => `${root}/`).join(", ")}; ${openTasks} open of ${totalTasks} plan tasks`;
}
