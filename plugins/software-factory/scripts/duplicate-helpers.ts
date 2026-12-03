/**
 * Code lint: one helper defined in more than one source file.
 *
 * Test files join the body rule only: a copied body is a copy wherever it
 * sits, but a test-local fixture name is local by design, and a src/test name
 * match is coincidence rather than drift. The allowlist grandfathers
 * pre-existing test copies; entries are only ever removed, and the entry count is capped by a ceiling. To list the raw
 * problems after fixing entries:
 *   bun scripts/duplicate-helpers.ts <root>
 * then drop the fixed entries from the allowlist. Never add a new violation
 * to the allowlist: fix it in code.
 */

import fs from "node:fs";
import path from "node:path";
import type { Node } from "oxc-parser";
import { parseSource, textOf, type ParsedSource } from "./ast.js";
import { walkFiles } from "../src/core/files.js";

/** Bodies shorter than this are small enough to restate without a utility seam. */
const MIN_BODY_CHARS = 100;

/** A script's entry point, not a helper: every executable names one `main`. */
const ENTRY_POINTS: ReadonlySet<string> = new Set(["main"]);

/** Pre-existing duplicates the gate grandfathers; a stale entry fails. */
const ALLOWLIST_REL = "config/duplicate-helpers-allowlist.json";

/** The most entries the allowlist may hold; lower it as entries leave, never raise it. */
const ALLOWLIST_CEILING = 0;

interface Helper {
  file: string;
  name: string;
  body: string;
}

function relative(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

function normalizeBody(body: string): string {
  return body
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function addHelper(
  helpers: Helper[],
  root: string,
  file: string,
  parsed: ParsedSource,
  name: string,
  body: Node,
): void {
  helpers.push({
    file: relative(root, file),
    name,
    body: normalizeBody(textOf(parsed, body)),
  });
}

/** The function an initializer writes, when it is one. */
function functionBody(initializer: Node | null): Node | undefined {
  if (initializer === null) return undefined;
  if (
    initializer.type === "ArrowFunctionExpression" ||
    initializer.type === "FunctionExpression"
  ) {
    return initializer.body ?? undefined;
  }
  return undefined;
}

/** The declaration an exported statement carries, when it carries one. */
function unexported(statement: Node): Node {
  if (
    statement.type === "ExportNamedDeclaration" ||
    statement.type === "ExportDefaultDeclaration"
  ) {
    const declaration = statement.declaration;
    if (declaration !== null && declaration !== undefined) return declaration;
  }
  return statement;
}

/**
 * A file's module-scope helpers: named function declarations and const
 * function expressions. A closure inside one function is local to it, and a
 * method is part of its class, so neither is a helper a copy should share.
 */
function helpersIn(root: string, file: string): Helper[] {
  const parsed = parseSource(file, fs.readFileSync(file, "utf8"));
  const helpers: Helper[] = [];
  for (const exported of parsed.program.body) {
    const statement = unexported(exported);
    if (
      statement.type === "FunctionDeclaration" &&
      statement.id !== null &&
      statement.body !== null
    ) {
      addHelper(helpers, root, file, parsed, statement.id.name, statement.body);
      continue;
    }
    if (statement.type !== "VariableDeclaration") continue;
    for (const declaration of statement.declarations) {
      const body = functionBody(declaration.init);
      if (declaration.id.type === "Identifier" && body !== undefined) {
        addHelper(helpers, root, file, parsed, declaration.id.name, body);
      }
    }
  }
  return helpers;
}

/** Every module-scope helper under `dirs`, in stable walk order. */
function helpersInDirs(root: string, dirs: readonly string[]): Helper[] {
  return dirs.flatMap((dir) =>
    walkFiles(path.join(root, dir), (file) => file.endsWith(".ts")).flatMap(
      (file) => helpersIn(root, file),
    ),
  );
}

/** One helper per file: a helper restated inside one file is a local choice. */
function firstPerFile(group: readonly Helper[]): Helper[] {
  return [...new Map(group.map((item) => [item.file, item])).values()];
}

function pairKey(name: string, a: Helper, b: Helper): string {
  return [name, a.file, b.file].sort().join("\u0000");
}

/** Bodies copied into two files, of the length the body rule judges. */
function bodyProblems(
  helpers: readonly Helper[],
  reported: Set<string>,
): string[] {
  const byBody = new Map<string, Helper[]>();
  for (const helper of helpers) {
    if (helper.body.length < MIN_BODY_CHARS) continue;
    const group = byBody.get(helper.body) ?? [];
    group.push(helper);
    byBody.set(helper.body, group);
  }
  const problems: string[] = [];
  for (const group of byBody.values()) {
    const [first, ...rest] = firstPerFile(group);
    if (!first) continue;
    for (const other of rest) {
      reported.add(pairKey(first.name, first, other));
      problems.push(
        `code lint: duplicated helper "${first.name}" in ${first.file} and ${other.file} (same body)`,
      );
    }
  }
  return problems;
}

/** A helper name two files define, when the body rule did not report it. */
function nameProblems(
  helpers: readonly Helper[],
  reported: ReadonlySet<string>,
): string[] {
  const byName = new Map<string, Helper[]>();
  for (const helper of helpers) {
    if (ENTRY_POINTS.has(helper.name)) continue;
    const group = byName.get(helper.name) ?? [];
    group.push(helper);
    byName.set(helper.name, group);
  }
  const problems: string[] = [];
  for (const [name, group] of byName) {
    const [first, ...rest] = firstPerFile(group);
    if (!first) continue;
    for (const other of rest) {
      if (reported.has(pairKey(name, first, other))) continue;
      problems.push(
        `code lint: duplicated helper name "${name}" in ${first.file} and ${other.file} (same name)`,
      );
    }
  }
  return problems;
}

/** The allowlisted problem strings, or none when the root carries no list. */
function loadAllowlistEntries(root: string): string[] {
  const file = path.join(root, ALLOWLIST_REL);
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, "utf8")) as string[];
}

/** Every duplicate the rules find, before the allowlist excuses any. */
function rawDuplicateProblems(root: string): string[] {
  const reported = new Set<string>();
  const bodies = bodyProblems(
    helpersInDirs(root, ["src", "scripts", "test"]),
    reported,
  );
  const names = nameProblems(helpersInDirs(root, ["src", "scripts"]), reported);
  return [...bodies, ...names];
}

/**
 * Reports a body copied into more than one file, and a name two shipped files
 * both define even when the bodies differ. The name is the drift signal: a
 * helper that moved to a shared module cannot fork silently. Test files join
 * the body rule only; pre-existing test copies the allowlist names pass, and
 * an allowlist entry with no duplicate left fails so the list only shrinks.
 */
export function duplicateHelperProblems(
  root: string,
  ceiling = ALLOWLIST_CEILING,
): string[] {
  const fresh = rawDuplicateProblems(root);
  const current = new Set(fresh);
  const allowed = loadAllowlistEntries(root);
  const problems = fresh.filter((problem) => !allowed.includes(problem));
  if (allowed.length > ceiling) {
    problems.push(
      `code lint: ${ALLOWLIST_REL} holds ${allowed.length} entries, over its ceiling of ${ceiling}; the list only shrinks`,
    );
  }
  for (const entry of [...allowed].sort()) {
    if (!current.has(entry)) {
      problems.push(
        `code lint: stale entry in ${ALLOWLIST_REL}; remove it: ${entry}`,
      );
    }
  }
  return problems;
}

if (import.meta.main) {
  const root = process.argv[2] ?? path.join(import.meta.dir, "..");
  process.stdout.write(
    `${JSON.stringify(rawDuplicateProblems(root).sort(), null, 2)}\n`,
  );
}
