/**
 * Cache-key coverage of what tests read above the package: every path a test
 * reads through `treeFile` or `FACTORY_TREE_ROOT` (`tree-reads.ts`),
 * `INTENT.md` link target and tracked `.sh` file (the shell lint test scans
 * them all) must fall under `TREE_INPUTS`, or a cached suite replays green
 * over an edit to it. A lint pass, not a test: a new `.sh` file moves no
 * cache key, so a cached test would not run to see it.
 */

import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";
import { intentLinkTargets } from "../src/kernel/intent-links.js";
import { repoRel } from "../src/kernel/intent-slugs.js";
import { TREE_INPUTS } from "./run-tests-cached-core.js";
import { trackedShellFiles } from "./shell-lint.js";
import { treeReads } from "./tree-reads.js";

/** This package's path in the tree `TREE_INPUTS` describes. */
const PACKAGE_PATH = "plugins/software-factory";

function isAtOrBelow(rel: string, dir: string): boolean {
  return rel === dir || rel.startsWith(`${dir}/`);
}

function isTreeInput(rel: string): boolean {
  return TREE_INPUTS.some((input) => isAtOrBelow(rel, input));
}

/** Tree reads of the package's test sources that no tree input covers. */
function testReads(root: string): string[] {
  return walkFiles(path.join(root, "test"), (file) =>
    file.endsWith(".ts"),
  ).flatMap((file) => uncoveredReads(root, file));
}

/** One test source's tree reads that no tree input covers, or cannot check. */
function uncoveredReads(root: string, file: string): string[] {
  const name = hostOs().repoPath(path.relative(root, file));
  return treeReads(file, fs.readFileSync(file, "utf8")).flatMap((read) => {
    const where = `${name}:${read.line}`;
    if ("unchecked" in read) {
      return [
        `${where} ${read.unchecked}, so its cache coverage cannot be checked`,
      ];
    }
    return isTreeInput(path.posix.normalize(read.rel))
      ? []
      : [`${where} reads ${read.rel}`];
  });
}

/** `INTENT.md` link targets in the tree that no tree input covers. */
function intentLinks(treeRoot: string): string[] {
  const intent = path.join(treeRoot, "INTENT.md");
  if (!fs.existsSync(intent)) return [];
  return intentLinkTargets(fs.readFileSync(intent, "utf8")).flatMap(
    (target) => {
      const rel = repoRel(treeRoot, path.resolve(treeRoot, target));
      return rel === undefined || isTreeInput(rel)
        ? []
        : [`INTENT.md links ${rel}`];
    },
  );
}

/** Tracked `.sh` files outside the package that no tree input covers. */
function shellFiles(treeRoot: string): string[] {
  return trackedShellFiles(treeRoot)
    .map((file) => hostOs().repoPath(path.relative(treeRoot, file)))
    .filter((rel) => !isAtOrBelow(rel, PACKAGE_PATH) && !isTreeInput(rel))
    .map((rel) => `the shell lint test reads ${rel}`);
}

/**
 * Reads of `root`'s tests in `treeRoot` that enter no suite's cache key. Empty
 * for a tree that does not hold this package: `TREE_INPUTS` says nothing of it.
 */
export function treeInputsProblems(root: string, treeRoot: string): string[] {
  if (!fs.existsSync(path.join(treeRoot, PACKAGE_PATH, "package.json"))) {
    return [];
  }
  return [
    ...testReads(root),
    ...intentLinks(treeRoot),
    ...shellFiles(treeRoot),
  ].map(
    (problem) =>
      `tree inputs lint: ${problem}; cover it in TREE_INPUTS (scripts/run-tests-cached-core.ts)`,
  );
}
