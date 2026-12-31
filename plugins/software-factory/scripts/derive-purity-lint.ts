/**
 * Layer lint: state derivation stays pure of gates, prompts, store and git.
 * Walks every value import, value re-export and literal dynamic import
 * reachable from `src/kernel/derive.ts`, `src/kernel/derive-*.ts` and
 * `src/kernel/derive/**` so neither direct nor transitive imports can pull
 * those modules into replay. Type-only imports and exports are allowed.
 */

import fs from "node:fs";
import path from "node:path";
import type { Node } from "oxc-parser";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";
import { parseSource, stringValue } from "./ast.js";

const FORBIDDEN_RULES: readonly {
  readonly category: string;
  readonly match: (rel: string) => boolean;
}[] = [
  {
    category: "gates",
    match: (rel) =>
      rel === "src/kernel/gates.ts" ||
      rel === "src/kernel/gates-normalise.ts" ||
      rel === "src/kernel/gates-capture.ts" ||
      rel === "src/kernel/gates-cpus.ts" ||
      rel === "src/kernel/gates-deadline.ts" ||
      rel === "src/kernel/dev-cicd-gates.ts" ||
      rel === "src/kernel/gate-command.ts" ||
      rel === "src/kernel/gate-alone.ts" ||
      rel === "src/kernel/gate-budget.ts" ||
      rel === "src/kernel/gate-walls.ts",
  },
  {
    category: "prompts",
    match: (rel) =>
      rel === "src/kernel/prompts.ts" ||
      /^src\/kernel\/prompts-[^/]+\.ts$/.test(rel),
  },
  {
    category: "store",
    match: (rel) =>
      rel === "src/kernel/store.ts" || rel.startsWith("src/kernel/store/"),
  },
  {
    category: "git",
    match: (rel) => rel.startsWith("src/core/git/"),
  },
];

function isImplementationTs(file: string): boolean {
  return file.endsWith(".ts") && !file.endsWith(".d.ts");
}

function forbiddenCategory(rel: string): string | undefined {
  return FORBIDDEN_RULES.find((rule) => rule.match(rel))?.category;
}

function deriveRootFiles(root: string): string[] {
  const kernelDir = path.join(root, "src", "kernel");
  if (!fs.existsSync(kernelDir)) return [];
  const roots: string[] = [];
  for (const entry of fs.readdirSync(kernelDir, { withFileTypes: true })) {
    if (!entry.isFile() || !isImplementationTs(entry.name)) continue;
    if (entry.name === "derive.ts" || entry.name.startsWith("derive-")) {
      roots.push(path.join(kernelDir, entry.name));
    }
  }
  const deriveDir = path.join(kernelDir, "derive");
  if (fs.existsSync(deriveDir)) {
    roots.push(...walkFiles(deriveDir, isImplementationTs));
  }
  return roots.sort();
}

function isValueImport(node: Node): boolean {
  if (node.type !== "ImportDeclaration") return false;
  if (node.importKind === "type") return false;
  if (node.specifiers.length === 0) return true;
  return node.specifiers.some(
    (spec) => spec.type !== "ImportSpecifier" || spec.importKind !== "type",
  );
}

function isValueExport(node: Node): boolean {
  if (node.type === "ExportAllDeclaration") {
    return node.exportKind !== "type";
  }
  if (node.type === "ExportNamedDeclaration" && node.source !== null) {
    if (node.exportKind === "type") return false;
    return node.specifiers.some((spec) => spec.exportKind !== "type");
  }
  return false;
}

function resolveRelative(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const withoutExt = specifier.replace(/\.js$/, "");
  const asFile = path.resolve(path.dirname(fromFile), `${withoutExt}.ts`);
  if (fs.existsSync(asFile) && fs.statSync(asFile).isFile()) return asFile;
  const asRaw = path.resolve(path.dirname(fromFile), specifier);
  if (fs.existsSync(asRaw) && fs.statSync(asRaw).isFile()) return asRaw;
  const asIndex = path.resolve(path.dirname(fromFile), withoutExt, "index.ts");
  if (fs.existsSync(asIndex) && fs.statSync(asIndex).isFile()) return asIndex;
  return null;
}

function valueImportTargets(file: string): string[] {
  const source = fs.readFileSync(file, "utf8");
  const parsed = parseSource(file, source);
  const targets = new Set<string>();
  const add = (specifier: string | null) => {
    if (specifier === null) return;
    const resolved = resolveRelative(file, specifier);
    if (resolved !== null) targets.add(resolved);
  };
  for (const node of parsed.nodes) {
    if (isValueImport(node) || isValueExport(node)) {
      const sourceNode = (node as { source?: Node | null }).source;
      if (sourceNode) add(stringValue(sourceNode));
      continue;
    }
    if (node.type === "ImportExpression") {
      add(stringValue(node.source));
    }
  }
  return [...targets].sort();
}

export function derivePurityProblems(root: string): string[] {
  const resolvedRoot = path.resolve(root);
  const relOf = (file: string) =>
    hostOs().repoPath(path.relative(resolvedRoot, file));
  const importsCache = new Map<string, string[]>();
  const importsOf = (file: string): string[] => {
    let cached = importsCache.get(file);
    if (cached === undefined) {
      cached = valueImportTargets(file);
      importsCache.set(file, cached);
    }
    return cached;
  };

  const problems: string[] = [];
  for (const entry of deriveRootFiles(resolvedRoot)) {
    const visited = new Set<string>([entry]);
    const reported = new Set<string>();
    const queue: { file: string; chain: string[] }[] = [
      { file: entry, chain: [relOf(entry)] },
    ];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const next of importsOf(current.file)) {
        const nextRel = relOf(next);
        const chain = [...current.chain, nextRel];
        const category = forbiddenCategory(nextRel);
        if (category !== undefined) {
          if (!reported.has(category)) {
            reported.add(category);
            problems.push(
              `derive purity lint: ${category} reached via ${chain.join(" -> ")}`,
            );
          }
          continue;
        }
        if (!visited.has(next)) {
          visited.add(next);
          queue.push({ file: next, chain });
        }
      }
    }
  }
  return problems;
}

if (import.meta.main) {
  const problems = derivePurityProblems(process.argv[2] ?? ".");
  for (const problem of problems) console.log(problem);
  process.exit(problems.length > 0 ? 1 : 0);
}
