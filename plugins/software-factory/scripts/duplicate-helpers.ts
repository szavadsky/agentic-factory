/** Code lint: one helper defined in more than one source file. */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript-compiler";
import { walkFiles } from "../src/core/files.js";

/** Bodies shorter than this are small enough to restate without a utility seam. */
const MIN_BODY_CHARS = 100;

/** A script's entry point, not a helper: every executable names one `main`. */
const ENTRY_POINTS: ReadonlySet<string> = new Set(["main"]);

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
  source: ts.SourceFile,
  name: string,
  body: ts.ConciseBody,
): void {
  helpers.push({
    file: relative(root, file),
    name,
    body: normalizeBody(body.getText(source)),
  });
}

/**
 * A file's module-scope helpers: named function declarations and const
 * function expressions. A closure inside one function is local to it, and a
 * method is part of its class, so neither is a helper a copy should share.
 */
function helpersIn(root: string, file: string): Helper[] {
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const helpers: Helper[] = [];
  for (const statement of source.statements) {
    if (
      ts.isFunctionDeclaration(statement) &&
      statement.name &&
      statement.body
    ) {
      addHelper(
        helpers,
        root,
        file,
        source,
        statement.name.text,
        statement.body,
      );
      continue;
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer;
      if (
        ts.isIdentifier(declaration.name) &&
        initializer &&
        (ts.isArrowFunction(initializer) ||
          ts.isFunctionExpression(initializer))
      ) {
        addHelper(
          helpers,
          root,
          file,
          source,
          declaration.name.text,
          initializer.body,
        );
      }
    }
  }
  return helpers;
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

/**
 * Reports a body copied into more than one file, and a name two files both
 * define even when the bodies differ. The name is the drift signal: a helper
 * that moved to a shared module cannot fork silently.
 */
export function duplicateHelperProblems(root: string): string[] {
  const helpers = ["src", "scripts"].flatMap((dir) =>
    walkFiles(path.join(root, dir), (file) => file.endsWith(".ts")).flatMap(
      (file) => helpersIn(root, file),
    ),
  );
  const reported = new Set<string>();
  return [
    ...bodyProblems(helpers, reported),
    ...nameProblems(helpers, reported),
  ];
}
