/**
 * Code lint: a removal or rename that skips the shared auto-retry. Windows
 * holds handles past a process's exit, so a single attempt fails at random;
 * `src/core/fs-retry.ts` owns every such call. A call inside `retryFs` or
 * `retryFsSync` is already retried. `rmdir` is left alone: callers read its
 * `ENOTEMPTY` as the answer.
 */

import fs from "node:fs";
import path from "node:path";
import type { ImportDeclarationSpecifier, Node } from "oxc-parser";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";
import { lineOf, type ParsedSource, parseSource, textOf } from "./ast.js";

interface FsBindings {
  modules: Set<string>;
  members: { node: Node; name: string }[];
}

const GUARDED: ReadonlySet<string> = new Set([
  "rm",
  "rmSync",
  "rename",
  "renameSync",
  "unlink",
  "unlinkSync",
]);
const WRAPPERS: ReadonlySet<string> = new Set(["retryFs", "retryFsSync"]);
const FS_MODULE = /^(node:)?fs(\/promises)?$/;
const HOME = "src/core/fs-retry.ts";
const SCANNED = ["bin", "scripts", "src", "test"];
const isTypeScript = (file: string): boolean => /\.tsx?$/.test(file);

/** Files one `fs` import specifier: a whole-module alias or a guarded member. */
function bindSpecifier(spec: ImportDeclarationSpecifier, into: FsBindings) {
  if (spec.type !== "ImportSpecifier") {
    into.modules.add(spec.local.name);
    return;
  }
  if (spec.imported.type !== "Identifier") return;
  const name = spec.imported.name;
  if (name === "promises") into.modules.add(spec.local.name);
  else if (GUARDED.has(name)) into.members.push({ node: spec, name });
}

function fsBindings(parsed: ParsedSource): FsBindings {
  const bindings: FsBindings = { modules: new Set(), members: [] };
  for (const node of parsed.program.body) {
    if (node.type !== "ImportDeclaration") continue;
    if (!FS_MODULE.test(String(node.source.value))) continue;
    for (const spec of node.specifiers) bindSpecifier(spec, bindings);
  }
  return bindings;
}

/** The guarded operation a call spells on an `fs` module, else undefined. */
function guardedCall(
  parsed: ParsedSource,
  node: Node,
  modules: ReadonlySet<string>,
): string | undefined {
  if (node.type !== "CallExpression") return undefined;
  const callee = node.callee;
  if (callee.type !== "MemberExpression") return undefined;
  if (callee.property.type !== "Identifier") return undefined;
  if (!GUARDED.has(callee.property.name)) return undefined;
  const owner = textOf(parsed, callee.object).replace(/\.promises$/, "");
  return modules.has(owner) ? callee.property.name : undefined;
}

function isRetried(parsed: ParsedSource, node: Node): boolean {
  for (let at = parsed.parent.get(node); at; at = parsed.parent.get(at)) {
    if (at.type !== "CallExpression" || at.callee.type !== "Identifier") {
      continue;
    }
    if (WRAPPERS.has(at.callee.name)) return true;
  }
  return false;
}

function unretriedCalls(rel: string, source: string): string[] {
  const parsed = parseSource(rel, source);
  const { modules, members } = fsBindings(parsed);
  const problem = (node: Node, name: string) =>
    `${rel}:${lineOf(parsed, node.start)}: fs ${name} without auto-retry; use ${HOME}`;
  const found = members.map(({ node, name }) => problem(node, name));
  for (const node of parsed.nodes) {
    const name = guardedCall(parsed, node, modules);
    if (name && !isRetried(parsed, node)) found.push(problem(node, name));
  }
  return found;
}

export function fsRetryLintProblems(root: string): string[] {
  const problems: string[] = [];
  for (const dir of SCANNED) {
    for (const file of walkFiles(path.join(root, dir), isTypeScript)) {
      const rel = hostOs().repoPath(path.relative(root, file));
      if (rel === HOME || rel.startsWith("test/fixtures/")) continue;
      problems.push(...unretriedCalls(rel, fs.readFileSync(file, "utf8")));
    }
  }
  return problems;
}

if (import.meta.main) {
  const problems = fsRetryLintProblems(process.argv[2] ?? ".");
  for (const problem of problems) console.log(problem);
  process.exit(problems.length > 0 ? 1 : 0);
}
