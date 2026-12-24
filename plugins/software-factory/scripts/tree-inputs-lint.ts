/**
 * Cache-key coverage of what tests read above the package: the path of every
 * direct `treeFile` call under `test/` and every tracked `.sh` file (the shell
 * lint test scans them all) must fall under `TREE_INPUTS`, or a cached suite
 * replays green over an edit to it. A lint pass, not a test: a new `.sh` file
 * moves no cache key, so a cached test would not run to see it.
 *
 * Only that plain rule is checked: a read through another name for `treeFile`,
 * or through a path built by hand, goes unseen.
 */

import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";
import { lineOf, parseSource, stringValue } from "./ast.js";
import { TREE_INPUTS } from "./run-tests-cached-core.js";
import { trackedShellFiles } from "./shell-lint.js";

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

/** One test source's `treeFile` calls that are uncovered or uncheckable. */
function uncoveredReads(root: string, file: string): string[] {
  const source = fs.readFileSync(file, "utf8");
  if (!source.includes("treeFile")) return [];
  const parsed = parseSource(file, source);
  const name = hostOs().repoPath(path.relative(root, file));
  return parsed.nodes.flatMap((node) => {
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "Identifier" ||
      node.callee.name !== "treeFile"
    ) {
      return [];
    }
    const where = `${name}:${lineOf(parsed, node.start)}`;
    const [arg] = node.arguments;
    const rel = arg === undefined ? null : stringValue(arg);
    if (rel === null) {
      return [
        `${where} passes treeFile() a path that is not a string literal, so its cache coverage cannot be checked`,
      ];
    }
    return isTreeInput(path.posix.normalize(rel))
      ? []
      : [`${where} reads ${rel}`];
  });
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
  return [...testReads(root), ...shellFiles(treeRoot)].map(
    (problem) =>
      `tree inputs lint: ${problem}; cover it in TREE_INPUTS (scripts/run-tests-cached-core.ts)`,
  );
}
