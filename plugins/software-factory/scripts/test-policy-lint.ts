/**
 * Deterministic AST check rejecting test files that read shipped config or
 * prompt content (`config/`, `prompts/`, `.factory/repo.yaml`) to assert on it.
 * A test builds its own fixture instead. Current violators sit in a ratchet
 * allowlist of exact paths that only shrinks.
 */

import fs from "node:fs";
import path from "node:path";
import type { Node } from "oxc-parser";
import { lineOf, parseSource, textOf, type ParsedSource } from "./ast.js";

const ALLOWLIST_REL = "config/test-policy-allowlist.json";

/** Expressions that root a path at the shipped package or repo tree. */
const SHIPPED_ROOT_NAME =
  /^(PACKAGE_ROOT|PKG_ROOT|REPO_ROOT|PLUGIN_ROOT|treeFile|packageRoot|pkgRoot|repoRoot|__dirname)$/;

const IMPORT_META_ROOT = /^import\.meta\.(dir|dirname|url)$/;

const SHIPPED_PATH =
  /(^|\/)(config|prompts)(\/|$)|(^|\/)\.factory\/repo\.yaml$/;

/** A root-relative specifier that names shipped content. */
const SHIPPED_IMPORT = /^(config|prompts)\/|^\.factory\/repo\.yaml$/;

const PATH_BUILDERS = new Set(["path.join", "path.resolve", "join", "resolve"]);

function collectTestFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTestFiles(full));
    else if (entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out.sort();
}

function loadPolicyAllowlist(root: string): string[] {
  const file = path.join(root, ALLOWLIST_REL);
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, "utf8")) as string[];
}

function stringArg(node: Node): string | null {
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function joinedLiteral(args: Node[]): string {
  return args
    .map(stringArg)
    .filter((part): part is string => part !== null)
    .join("/")
    .replaceAll("\\", "/");
}

/** Lines where a test reads shipped content: a rooted path, a `treeFile` lookup or an import. */
function shippedReads(root: string, file: string): number[] {
  const parsed: ParsedSource = parseSource(file, fs.readFileSync(file, "utf8"));
  const anchorNames = new Set<string>();
  /** True when an identifier or `import.meta` member inside the node names a root; string contents never count. */
  const isAnchored = (outer: Node): boolean =>
    parsed.nodes.some(
      (node) =>
        node.start >= outer.start &&
        node.end <= outer.end &&
        ((node.type === "Identifier" &&
          (SHIPPED_ROOT_NAME.test(node.name) || anchorNames.has(node.name))) ||
          (node.type === "MemberExpression" &&
            IMPORT_META_ROOT.test(textOf(parsed, node)))),
    );
  for (const node of parsed.nodes) {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init &&
      isAnchored(node.init)
    ) {
      anchorNames.add(node.id.name);
    }
  }
  const importsShipped = (spec: Node | null): boolean => {
    const specifier = spec ? stringArg(spec) : null;
    if (specifier === null || !specifier.startsWith(".")) return false;
    const rel = path
      .relative(root, path.resolve(path.dirname(file), specifier))
      .split(path.sep)
      .join("/");
    return SHIPPED_IMPORT.test(rel);
  };
  const lines: number[] = [];
  for (const node of parsed.nodes) {
    let shipped = false;
    if (node.type === "ImportDeclaration" || node.type === "ImportExpression") {
      shipped = importsShipped(node.source);
    } else if (node.type === "NewExpression") {
      const [spec, base] = node.arguments;
      shipped =
        textOf(parsed, node.callee) === "URL" &&
        base !== undefined &&
        textOf(parsed, base) === "import.meta.url" &&
        importsShipped(spec ?? null);
    } else if (node.type === "CallExpression") {
      const callee = textOf(parsed, node.callee);
      const literal = joinedLiteral(node.arguments);
      shipped =
        callee === "treeFile"
          ? SHIPPED_PATH.test(literal)
          : PATH_BUILDERS.has(callee) &&
            SHIPPED_PATH.test(literal) &&
            node.arguments.some(isAnchored);
    }
    if (shipped) lines.push(lineOf(parsed, node.start));
  }
  return lines;
}

/** Test files under `test/` that assert on shipped content, minus the allowlist. */
export function testPolicyProblems(root: string): string[] {
  const allowlist = new Set(loadPolicyAllowlist(root));
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const file of collectTestFiles(path.join(root, "test"))) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const lines = shippedReads(root, file);
    if (lines.length === 0) continue;
    seen.add(rel);
    if (allowlist.has(rel)) continue;
    problems.push(
      `test policy lint: ${rel}:${lines[0]} reads shipped config or prompt content; build a fixture instead`,
    );
  }
  for (const entry of [...allowlist].sort()) {
    if (!seen.has(entry)) {
      problems.push(
        `test policy lint: stale allowlist entry "${entry}" in ${ALLOWLIST_REL}`,
      );
    }
  }
  return problems;
}
