/**
 * Deterministic AST check rejecting test files that read shipped content (`config/`, `prompts/`, `skills/`, `.github/`, `.factory/repo.yaml`, plugin manifest, `SKILL.md`) to assert on it, including loader calls fed the package's shipped root.
 * A test builds its own fixture instead.
 */

import fs from "node:fs";
import path from "node:path";
import type { CallExpression, Node } from "oxc-parser";
import { lineOf, parseSource, textOf, type ParsedSource } from "./ast.js";

/** Expressions that root a path at the shipped package or repo tree. */
const SHIPPED_ROOT_NAME =
  /^(PACKAGE_ROOT|PKG_ROOT|REPO_ROOT|PLUGIN_ROOT|PLUGIN_DIR|SKILL_DIR|treeFile|packageRoot|pkgRoot|repoRoot|__dirname)$/;

const IMPORT_META_ROOT = /^import\.meta\.(dir|dirname|url)$/;

const SHIPPED_PATH =
  /(^|\/)(config|prompts|skills)(\/|$)|(^|\/)\.factory\/repo\.yaml$|(^|\/)\.github(\/|$)|(^|\/)\.claude-plugin(\/|$)|SKILL\.md/;

/** A root-relative specifier that names shipped content. */
const SHIPPED_IMPORT = /^(config|prompts|skills)(\/|$)|^\.factory\/repo\.yaml$/;

/** Entry points that read the shipped config and prompts when handed the shipped root. */
const SHIPPED_LOADERS = new Set([
  "loadConfigs",
  "loadProcessConfig",
  "loadRunConfig",
  "loadPrompts",
  "dryRunPrompts",
  "pluginManifestProblems",
]);

const FIXTURE_PATH = /(^|\/)fixtures(\/|$)/;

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

/** Names a test binds to its own `fixtures/` tree, which no root-name match may flag. */
function fixtureRootNames(parsed: ParsedSource): Set<string> {
  const names = new Set<string>();
  for (const node of parsed.nodes) {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init?.type === "CallExpression" &&
      PATH_BUILDERS.has(textOf(parsed, node.init.callee)) &&
      FIXTURE_PATH.test(joinedLiteral(node.init.arguments))
    ) {
      names.add(node.id.name);
    }
  }
  return names;
}

/** True when the identifier reads a binding: member and key names never re-anchor (`repo.dir` must not anchor `dir`). */
function isBindingRead(parsed: ParsedSource, node: Node): boolean {
  const parent = parsed.parent.get(node);
  if (parent === undefined) return true;
  const bag = parent as unknown as Record<string, unknown>;
  if (bag.computed === true) return true;
  if (parent.type === "MemberExpression" && bag.property === node) return false;
  if (
    (parent.type === "Property" ||
      parent.type === "PropertyDefinition" ||
      parent.type === "MethodDefinition") &&
    bag.key === node &&
    bag.value !== node
  ) {
    return false;
  }
  return true;
}

/** `path.join(import.meta.dir, …literals)` resolves from the test file, so its own `fixtures/prompts/…` is not shipped. */
function metaRootedPath(
  parsed: ParsedSource,
  file: string,
  args: Node[],
): string | null {
  const [first, ...rest] = args;
  if (!first || !/^import\.meta\.(dir|dirname)$/.test(textOf(parsed, first))) {
    return null;
  }
  const literals = rest.map(stringArg);
  return literals.every((part) => part !== null)
    ? path.resolve(path.dirname(file), ...(literals as string[]))
    : null;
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
          isBindingRead(parsed, node) &&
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
  const fixtureRoots = fixtureRootNames(parsed);
  const isShippedRoot = (arg: Node): boolean => {
    if (arg.type === "Identifier") {
      return (
        (SHIPPED_ROOT_NAME.test(arg.name) || anchorNames.has(arg.name)) &&
        !fixtureRoots.has(arg.name)
      );
    }
    if (arg.type === "CallExpression") {
      const callee = textOf(parsed, arg.callee);
      if (callee === "treeFile") {
        return !FIXTURE_PATH.test(joinedLiteral(arg.arguments));
      }
      if (PATH_BUILDERS.has(callee)) {
        const shippedAnchored = parsed.nodes.some(
          (node) =>
            node.start >= arg.start &&
            node.end <= arg.end &&
            ((node.type === "Identifier" &&
              isBindingRead(parsed, node) &&
              ((SHIPPED_ROOT_NAME.test(node.name) &&
                !fixtureRoots.has(node.name)) ||
                (anchorNames.has(node.name) &&
                  !fixtureRoots.has(node.name)))) ||
              (node.type === "MemberExpression" &&
                IMPORT_META_ROOT.test(textOf(parsed, node)))),
        );
        return (
          shippedAnchored && !FIXTURE_PATH.test(joinedLiteral(arg.arguments))
        );
      }
    }
    return false;
  };
  const namesShippedTree = (absolute: string): boolean =>
    SHIPPED_IMPORT.test(
      path.relative(root, absolute).split(path.sep).join("/"),
    );
  const importsShipped = (spec: Node | null): boolean => {
    const specifier = spec ? stringArg(spec) : null;
    if (specifier === null || !specifier.startsWith(".")) return false;
    return namesShippedTree(path.resolve(path.dirname(file), specifier));
  };
  const callReadsShipped = (node: CallExpression): boolean => {
    const callee = textOf(parsed, node.callee);
    if (SHIPPED_LOADERS.has(callee)) return node.arguments.some(isShippedRoot);
    if (callee === "treeFile") {
      return SHIPPED_PATH.test(joinedLiteral(node.arguments));
    }
    if (!PATH_BUILDERS.has(callee)) return false;
    const metaRooted = metaRootedPath(parsed, file, node.arguments);
    if (metaRooted !== null) return namesShippedTree(metaRooted);
    const joined = joinedLiteral(node.arguments);
    const namesManifest = node.arguments.some(
      (arg) => textOf(parsed, arg) === "MANIFEST",
    );
    return (
      (SHIPPED_PATH.test(joined) || namesManifest) &&
      node.arguments.some(isAnchored) &&
      !FIXTURE_PATH.test(joined)
    );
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
      shipped = callReadsShipped(node);
    }
    if (shipped) lines.push(lineOf(parsed, node.start));
  }
  return lines;
}

/** Test files under `test/` that assert on shipped content. */
export function testPolicyProblems(root: string): string[] {
  const problems: string[] = [];
  for (const file of collectTestFiles(path.join(root, "test"))) {
    const lines = shippedReads(root, file);
    if (lines.length === 0) continue;
    const rel = path.relative(root, file).split(path.sep).join("/");
    problems.push(
      `test policy lint: ${rel}:${lines[0]} reads shipped config or prompt content; build a fixture instead`,
    );
  }
  return problems;
}
