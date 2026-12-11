/**
 * Interface lint: a type or interface declaration belongs in a type module, so
 * an implementation module never carries the public shape it implements. The
 * whole of `src` is held to the rule, with no scope and no allowlist.
 */

import fs from "node:fs";
import path from "node:path";
import type { Node } from "oxc-parser";
import { lineOf, parseSource } from "./ast.js";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";

/** One exported type declaration: where it starts and what it declares. */
interface TypeDeclaration {
  line: number;
  keyword: "interface" | "type";
  name: string;
}

/** A module that carries types: `types.ts`, a `types/` directory or `*-types.ts`. */
function isTypeModule(rel: string): boolean {
  const segments = rel.split("/");
  const base = segments.at(-1) ?? rel;
  return (
    base === "types.ts" ||
    base.endsWith("-types.ts") ||
    segments.slice(0, -1).includes("types")
  );
}

/** The interface or type alias an exported statement declares. */
function exportedType(
  statement: Node,
): { keyword: "interface" | "type"; name: string } | undefined {
  if (
    statement.type !== "ExportNamedDeclaration" &&
    statement.type !== "ExportDefaultDeclaration"
  ) {
    return undefined;
  }
  const declaration = statement.declaration;
  if (declaration === null || declaration === undefined) return undefined;
  if (declaration.type === "TSInterfaceDeclaration") {
    return { keyword: "interface", name: declaration.id.name };
  }
  if (declaration.type === "TSTypeAliasDeclaration") {
    return { keyword: "type", name: declaration.id.name };
  }
  return undefined;
}

/** The type declarations one implementation module exports. */
function declaredTypes(file: string): TypeDeclaration[] {
  const parsed = parseSource(file, fs.readFileSync(file, "utf8"));
  const found: TypeDeclaration[] = [];
  for (const statement of parsed.program.body) {
    const declaration = exportedType(statement);
    if (declaration === undefined) continue;
    found.push({ line: lineOf(parsed, statement.start), ...declaration });
  }
  return found;
}

/** Every exported type declared in an implementation module under `src`. */
export function interfaceLintProblems(root: string): string[] {
  const problems: string[] = [];
  const files = walkFiles(
    path.join(root, "src"),
    (file) => file.endsWith(".ts") && !file.endsWith(".d.ts"),
  );
  for (const file of files) {
    const rel = hostOs().repoPath(path.relative(root, file));
    if (isTypeModule(rel)) continue;
    for (const { line, keyword, name } of declaredTypes(file)) {
      problems.push(
        `interface lint: ${rel}:${line} exports ${keyword} "${name}"; a type module carries the declaration`,
      );
    }
  }
  return problems;
}
