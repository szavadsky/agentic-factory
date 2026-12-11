/**
 * Deterministic AST check rejecting test files that read shipped content (`config/`, `prompts/`, `skills/`, `.github/`, `.factory/repo.yaml`, plugin manifest, `SKILL.md`) to assert on it, including loader calls fed the package's shipped root.
 * A test builds its own fixture instead.
 */

import fs from "node:fs";
import path from "node:path";
import type { CallExpression, Node } from "oxc-parser";
import {
  ancestors,
  lineOf,
  parseSource,
  textOf,
  type ParsedSource,
} from "./ast.js";
import { hostOs } from "../src/core/os/index.js";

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

/** Function forms that bound an anchor or fixture name. */
const FUNCTION_SCOPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

interface RootBinding {
  name: string;
  scope: Node;
  start: number;
  isFixture: boolean;
  isAnchor: boolean;
}

/** Every name a pattern binds; default values and computed keys never bind. */
function patternNames(pattern: Node): string[] {
  const bag = pattern as unknown as Record<string, unknown>;
  switch (pattern.type) {
    case "Identifier":
      return [bag.name as string];
    case "AssignmentPattern":
      return patternNames(bag.left as Node);
    case "RestElement":
      return patternNames(bag.argument as Node);
    case "ObjectPattern": {
      const out: string[] = [];
      const props = (bag.properties as Node[] | undefined) ?? [];
      for (const prop of props) {
        if (prop.type === "Property") {
          out.push(...patternNames((prop as unknown as { value: Node }).value));
        } else if (prop.type === "RestElement") {
          out.push(...patternNames(prop));
        }
      }
      return out;
    }
    case "ArrayPattern": {
      const out: string[] = [];
      const elements = (bag.elements as (Node | null)[] | undefined) ?? [];
      for (const element of elements) {
        if (element) out.push(...patternNames(element));
      }
      return out;
    }
    case "TSParameterProperty":
      return patternNames(bag.parameter as Node);
    default:
      return [];
  }
}

/** Scopes enclosing a use, innermost first; the program closes the chain. */
function scopeChain(parsed: ParsedSource, node: Node): Node[] {
  const chain = ancestors(parsed, node).filter((item) =>
    FUNCTION_SCOPES.has(item.type),
  );
  chain.push(parsed.program);
  return chain;
}

function putBinding(
  byScope: Map<Node, Map<string, RootBinding>>,
  binding: RootBinding,
): void {
  let map = byScope.get(binding.scope);
  if (!map) {
    map = new Map();
    byScope.set(binding.scope, map);
  }
  map.set(binding.name, binding);
}

/** True when the initializer binds a `fixtures/` tree directly. */
function isFixtureInit(
  parsed: ParsedSource,
  init: Node | null | undefined,
): boolean {
  return (
    init?.type === "CallExpression" &&
    PATH_BUILDERS.has(textOf(parsed, init.callee)) &&
    FIXTURE_PATH.test(joinedLiteral(init.arguments))
  );
}

function collectParamBindings(
  parsed: ParsedSource,
  byScope: Map<Node, Map<string, RootBinding>>,
): void {
  for (const node of parsed.nodes) {
    if (!FUNCTION_SCOPES.has(node.type)) continue;
    const params = (node as unknown as { params?: Node[] }).params ?? [];
    for (const param of params) {
      for (const name of patternNames(param)) {
        putBinding(byScope, {
          name,
          scope: node,
          start: node.start,
          isFixture: false,
          isAnchor: false,
        });
      }
    }
  }
}

function collectRootBindings(parsed: ParsedSource): {
  byScope: Map<Node, Map<string, RootBinding>>;
  declarators: { binding: RootBinding; init: Node | null | undefined }[];
} {
  const byScope = new Map<Node, Map<string, RootBinding>>();
  collectParamBindings(parsed, byScope);
  const declarators: {
    binding: RootBinding;
    init: Node | null | undefined;
  }[] = [];
  for (const node of parsed.nodes) {
    if (node.type !== "VariableDeclarator") continue;
    const id = node.id;
    const init = node.init;
    const scope = scopeChain(parsed, node)[0] ?? parsed.program;
    if (id.type === "Identifier") {
      const binding: RootBinding = {
        name: id.name,
        scope,
        start: node.start,
        isFixture: isFixtureInit(parsed, init),
        isAnchor: false,
      };
      putBinding(byScope, binding);
      declarators.push({ binding, init });
    } else {
      for (const name of patternNames(id)) {
        putBinding(byScope, {
          name,
          scope,
          start: node.start,
          isFixture: false,
          isAnchor: false,
        });
      }
    }
  }
  declarators.sort((a, b) => a.binding.start - b.binding.start);
  return { byScope, declarators };
}

function resolveBinding(
  parsed: ParsedSource,
  byScope: Map<Node, Map<string, RootBinding>>,
  use: Node,
  name: string,
): RootBinding | undefined {
  for (const scope of scopeChain(parsed, use)) {
    const found = byScope.get(scope)?.get(name);
    if (found) return found;
  }
  return undefined;
}

function resolveBindingBefore(
  parsed: ParsedSource,
  byScope: Map<Node, Map<string, RootBinding>>,
  use: Node,
  name: string,
  beforeStart: number,
): RootBinding | undefined {
  for (const scope of scopeChain(parsed, use)) {
    const found = byScope.get(scope)?.get(name);
    if (found && found.start < beforeStart) return found;
  }
  return undefined;
}

/** True when the identifier names a shipped root in its own scope; a declaration-bound fixture root never does. */
function isRootIdentifier(
  parsed: ParsedSource,
  byScope: Map<Node, Map<string, RootBinding>>,
  node: Node,
): boolean {
  const name = (node as unknown as { name: string }).name;
  const resolved = resolveBinding(parsed, byScope, node, name);
  if (resolved?.isFixture) return false;
  if (SHIPPED_ROOT_NAME.test(name)) return true;
  return resolved?.isAnchor ?? false;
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

function declaratorIsAnchored(
  parsed: ParsedSource,
  byScope: Map<Node, Map<string, RootBinding>>,
  binding: RootBinding,
  init: Node,
): boolean {
  for (const node of parsed.nodes) {
    if (node.start < init.start || node.end > init.end) continue;
    if (
      node.type === "MemberExpression" &&
      IMPORT_META_ROOT.test(textOf(parsed, node))
    ) {
      return true;
    }
    if (node.type !== "Identifier" || !isBindingRead(parsed, node)) continue;
    const name = node.name;
    const resolved = resolveBindingBefore(
      parsed,
      byScope,
      node,
      name,
      binding.start,
    );
    if (resolved?.isFixture) continue;
    if (SHIPPED_ROOT_NAME.test(name) || resolved?.isAnchor) return true;
  }
  return false;
}

function markAnchors(
  parsed: ParsedSource,
  byScope: Map<Node, Map<string, RootBinding>>,
  declarators: { binding: RootBinding; init: Node | null | undefined }[],
): void {
  for (const { binding, init } of declarators) {
    if (init && declaratorIsAnchored(parsed, byScope, binding, init)) {
      binding.isAnchor = true;
    }
  }
}

/** Lines where a test reads shipped content: a rooted path, a `treeFile` lookup or an import. */
function shippedReads(root: string, file: string): number[] {
  const parsed: ParsedSource = parseSource(file, fs.readFileSync(file, "utf8"));
  const { byScope, declarators } = collectRootBindings(parsed);
  markAnchors(parsed, byScope, declarators);
  /** True when an identifier or `import.meta` member inside the node names a root; string contents never count. */
  const isAnchored = (outer: Node): boolean =>
    parsed.nodes.some(
      (node) =>
        node.start >= outer.start &&
        node.end <= outer.end &&
        ((node.type === "Identifier" &&
          isBindingRead(parsed, node) &&
          isRootIdentifier(parsed, byScope, node)) ||
          (node.type === "MemberExpression" &&
            IMPORT_META_ROOT.test(textOf(parsed, node)))),
    );
  const isShippedRoot = (arg: Node): boolean => {
    if (arg.type === "Identifier") {
      return (
        isBindingRead(parsed, arg) && isRootIdentifier(parsed, byScope, arg)
      );
    }
    if (arg.type === "CallExpression") {
      const callee = textOf(parsed, arg.callee);
      if (callee === "treeFile") {
        return !FIXTURE_PATH.test(joinedLiteral(arg.arguments));
      }
      if (PATH_BUILDERS.has(callee)) {
        return (
          isAnchored(arg) && !FIXTURE_PATH.test(joinedLiteral(arg.arguments))
        );
      }
    }
    return false;
  };
  const namesShippedTree = (absolute: string): boolean =>
    SHIPPED_IMPORT.test(hostOs().repoPath(path.relative(root, absolute)));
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
    const rel = hostOs().repoPath(path.relative(root, file));
    problems.push(
      `test policy lint: ${rel}:${lines[0]} reads shipped config or prompt content; build a fixture instead`,
    );
  }
  return problems;
}
