/**
 * Cache-key coverage of what tests read above the package: every `treeFile()`
 * path, `INTENT.md` link target and tracked `.sh` file (the shell lint test
 * scans them all) must fall under `TREE_INPUTS`, or a cached suite replays
 * green over an edit to it. A lint pass, not a test: a new `.sh` file moves no
 * cache key, so a cached test would not run to see it.
 */

import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";
import { intentLinkTargets } from "../src/kernel/intent-links.js";
import { repoRel } from "../src/kernel/intent-slugs.js";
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

/** `treeFile()` calls in the package's test sources that no tree input covers. */
function treeFileReads(root: string): string[] {
  return walkFiles(path.join(root, "test"), (file) =>
    file.endsWith(".ts"),
  ).flatMap((file) => uncoveredReads(root, file));
}

/** `treeFile()` calls in one test source that no tree input covers. */
function uncoveredReads(root: string, file: string): string[] {
  const problems: string[] = [];
  const source = fs.readFileSync(file, "utf8");
  if (!source.includes("treeFile")) return [];
  const parsed = parseSource(file, source);
  for (const node of parsed.nodes) {
    if (node.type !== "CallExpression") continue;
    const { callee } = node;
    if (callee.type !== "Identifier" || callee.name !== "treeFile") continue;
    const arg = node.arguments[0];
    const rel = arg === undefined ? null : stringValue(arg);
    if (rel !== null && isTreeInput(path.posix.normalize(rel))) continue;
    const where = `${hostOs().repoPath(path.relative(root, file))}:${lineOf(parsed, node.start)}`;
    problems.push(
      rel === null
        ? `${where} passes treeFile() a path that is not a string literal, so its cache coverage cannot be checked`
        : `${where} reads ${rel}`,
    );
  }
  return problems;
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
    ...treeFileReads(root),
    ...intentLinks(treeRoot),
    ...shellFiles(treeRoot),
  ].map(
    (problem) =>
      `tree inputs lint: ${problem}; cover it in TREE_INPUTS (scripts/run-tests-cached-core.ts)`,
  );
}
