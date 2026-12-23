/**
 * What one test source reads of the tree above the package, through
 * `treeFile` or a path built from `FACTORY_TREE_ROOT`. A use whose path the
 * source does not spell out is unchecked, never skipped.
 */

import path from "node:path";
import type { Node } from "oxc-parser";
import { lineOf, type ParsedSource, parseSource, stringValue } from "./ast.js";

/** A spelled-out tree path, or why the source does not show the path. */
export type TreeRead = { line: number } & (
  | { rel: string }
  | { unchecked: string }
);

type Finding = { node: Node } & ({ rel: string } | { unchecked: string });

const TREE_ROOT = "FACTORY_TREE_ROOT";
const ENV_OBJECTS = new Set(["process.env", "Bun.env", "import.meta.env"]);
const TREE_FILE_MODULE = /(^|\/)tree-file(\.[jt]s)?$/;
const WORKFLOW_LINT_MODULE = /(^|\/)ci-workflow-lint(\.[jt]s)?$/;
const PATH_MODULE = /^(node:)?path$/;
const PROCESS_MODULE = /^(node:)?process$/;

const VALUE_USE = "hands treeFile on as a value";
const TREE_ROOT_USE = `uses ${TREE_ROOT} other than to join literal segments onto it`;

/** The local names a source's static imports give what the scan follows. */
interface Bindings {
  treeFile: Set<string>;
  treeFileModule: Set<string>;
  path: Set<string>;
  pathMethod: Map<string, "join" | "resolve">;
  env: Set<string>;
  /**
   * `workflowProblems`, which may take `treeFile` as its resolver: it resolves
   * only this package's `scripts/`, which every suite's inputs cover.
   */
  workflowProblems: Set<string>;
}

interface Scan {
  parsed: ParsedSource;
  names: Bindings;
  findings: Finding[];
}

/** Records `local`, imported as `name` from the module `from`, if followed. */
function bindName(
  names: Bindings,
  from: string,
  name: string,
  local: string,
): void {
  if (TREE_FILE_MODULE.test(from)) {
    if (name === "treeFile") names.treeFile.add(local);
  } else if (PATH_MODULE.test(from)) {
    if (name === "join" || name === "resolve") {
      names.pathMethod.set(local, name);
    } else if (name === "posix") names.path.add(local);
  } else if (PROCESS_MODULE.test(from)) {
    if (name === "env") names.env.add(local);
  } else if (WORKFLOW_LINT_MODULE.test(from)) {
    if (name === "workflowProblems") names.workflowProblems.add(local);
  }
}

function importBindings(parsed: ParsedSource): Bindings {
  const names: Bindings = {
    treeFile: new Set(),
    treeFileModule: new Set(),
    path: new Set(),
    pathMethod: new Map(),
    env: new Set(),
    workflowProblems: new Set(),
  };
  for (const statement of parsed.program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    const from = statement.source.value;
    for (const specifier of statement.specifiers) {
      const local = specifier.local.name;
      if (specifier.type === "ImportSpecifier") {
        const { imported } = specifier;
        const name =
          imported.type === "Identifier" ? imported.name : imported.value;
        bindName(names, from, name, local);
      } else if (TREE_FILE_MODULE.test(from)) {
        names.treeFileModule.add(local);
      } else if (PATH_MODULE.test(from)) {
        names.path.add(local);
      }
    }
  }
  return names;
}

/** Whether an identifier reads a binding, rather than naming something. */
function isReference(scan: Scan, node: Node): boolean {
  const parent = scan.parsed.parent.get(node);
  if (parent === undefined) return true;
  switch (parent.type) {
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
      return false;
    case "ExportSpecifier": {
      // `export { x } from "..."` names the other module's export, not a binding.
      const declaration = scan.parsed.parent.get(parent);
      return (
        parent.local === node &&
        declaration?.type === "ExportNamedDeclaration" &&
        declaration.source === null
      );
    }
    case "MemberExpression":
      return parent.object === node || parent.computed;
    case "Property":
      return parent.key !== node || parent.computed;
  }
  for (let up: Node | undefined = parent; up; up = scan.parsed.parent.get(up)) {
    if (up.type === "TSTypeQuery") return false;
  }
  return true;
}

/** One reference to `treeFile`: a literal call, or a use that hides its path. */
function treeFileUse(scan: Scan, ref: Node): void {
  const parent = scan.parsed.parent.get(ref);
  if (parent?.type === "CallExpression") {
    if (parent.callee === ref) {
      const arg = parent.arguments[0];
      const rel = arg === undefined ? null : stringValue(arg);
      scan.findings.push(
        rel === null
          ? {
              node: parent,
              unchecked:
                "passes treeFile() a path that is not a string literal",
            }
          : { node: parent, rel },
      );
      return;
    }
    if (
      parent.arguments[1] === ref &&
      parent.callee.type === "Identifier" &&
      scan.names.workflowProblems.has(parent.callee.name)
    ) {
      return;
    }
  }
  scan.findings.push({ node: ref, unchecked: VALUE_USE });
}

function treeFileUses(scan: Scan, node: Node): void {
  const { names, parsed } = scan;
  const parent = parsed.parent.get(node);
  if (node.type === "Identifier") {
    // A call of the bare name counts whether or not an import binds it.
    const called =
      node.name === "treeFile" &&
      parent?.type === "CallExpression" &&
      parent.callee === node;
    if (called || (names.treeFile.has(node.name) && isReference(scan, node))) {
      treeFileUse(scan, node);
    } else if (
      names.treeFileModule.has(node.name) &&
      isReference(scan, node) &&
      !(parent?.type === "MemberExpression" && isTreeFileMember(names, parent))
    ) {
      scan.findings.push({ node, unchecked: VALUE_USE });
    }
  } else if (isTreeFileMember(names, node)) {
    treeFileUse(scan, node);
  }
}

/** A way to `tree-file.js` that leaves no static import to follow. */
function indirectImports(scan: Scan, node: Node): void {
  if (
    (node.type === "ImportExpression" &&
      TREE_FILE_MODULE.test(stringValue(node.source) ?? "")) ||
    (node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "require" &&
      node.arguments[0] !== undefined &&
      TREE_FILE_MODULE.test(stringValue(node.arguments[0]) ?? ""))
  ) {
    scan.findings.push({
      node,
      unchecked: "imports tree-file.js other than by a static import",
    });
  } else if (
    (node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration") &&
    TREE_FILE_MODULE.test(node.source?.value ?? "")
  ) {
    scan.findings.push({ node, unchecked: "re-exports tree-file.js" });
  }
}

/** `<namespace of tree-file>.treeFile`. */
function isTreeFileMember(names: Bindings, node: Node): boolean {
  return (
    node.type === "MemberExpression" &&
    node.object.type === "Identifier" &&
    names.treeFileModule.has(node.object.name) &&
    propertyName(node) === "treeFile"
  );
}

/** The property a member expression spells, else null. */
function propertyName(node: Node): string | null {
  if (node.type !== "MemberExpression") return null;
  if (node.computed) return stringValue(node.property);
  return node.property.type === "Identifier" ? node.property.name : null;
}

function isEnv(scan: Scan, node: Node): boolean {
  if (node.type === "Identifier") return scan.names.env.has(node.name);
  return ENV_OBJECTS.has(scan.parsed.source.slice(node.start, node.end));
}

function isTreeRootMember(scan: Scan, node: Node): boolean {
  return (
    node.type === "MemberExpression" &&
    propertyName(node) === TREE_ROOT &&
    isEnv(scan, node.object)
  );
}

/** Whether `parent` evaluates to `child`'s value. */
function passesThrough(parent: Node, child: Node): boolean {
  switch (parent.type) {
    case "TSNonNullExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "ParenthesizedExpression":
    case "ChainExpression":
      return true;
    case "LogicalExpression":
      return parent.operator !== "&&" || parent.right === child;
    case "ConditionalExpression":
      return parent.test !== child;
    default:
      return false;
  }
}

/** Whether the call is `node:path`'s `join` or `resolve`, and which. */
function pathMethod(scan: Scan, callee: Node): "join" | "resolve" | undefined {
  if (callee.type === "Identifier") {
    return scan.names.pathMethod.get(callee.name);
  }
  const method = propertyName(callee);
  if (method !== "join" && method !== "resolve") return undefined;
  if (callee.type !== "MemberExpression") return undefined;
  let object: Node = callee.object;
  if (propertyName(object) === "posix" && object.type === "MemberExpression") {
    object = object.object;
  }
  return object.type === "Identifier" && scan.names.path.has(object.name)
    ? method
    : undefined;
}

/** The tree path `join(root, ...)` spells, or null when it does not. */
function joinedRel(scan: Scan, call: Node, root: Node): string | null {
  if (call.type !== "CallExpression" || call.arguments[0] !== root) return null;
  const method = pathMethod(scan, call.callee);
  if (method === undefined || call.arguments.length < 2) return null;
  const segments: string[] = [];
  for (const arg of call.arguments.slice(1)) {
    const segment = stringValue(arg);
    if (segment === null) return null;
    segments.push(segment);
  }
  // `resolve` drops the root at an absolute segment; `join` keeps it.
  return method === "join"
    ? path.posix.join(...segments)
    : path.posix.relative("/tree", path.posix.resolve("/tree", ...segments));
}

/** One expression holding the tree root: follows it to where it is consumed. */
function treeRootUse(scan: Scan, source: Node): void {
  const { parent: parents } = scan.parsed;
  let node = source;
  let parent = parents.get(node);
  while (parent !== undefined && passesThrough(parent, node)) {
    node = parent;
    parent = parents.get(node);
  }
  switch (parent?.type) {
    case "ExpressionStatement":
    case "IfStatement":
    case "ConditionalExpression":
    case "LogicalExpression":
      // Only tested: a value that flows on was walked past above.
      return;
    case "UnaryExpression":
      if (["!", "typeof", "delete"].includes(parent.operator)) return;
      break;
    case "BinaryExpression":
      if (["==", "===", "!=", "!=="].includes(parent.operator)) return;
      break;
    case "AssignmentExpression":
      // Written over, or saved back into the environment.
      if (parent.left === node || isTreeRootMember(scan, parent.left)) return;
      break;
    case "VariableDeclarator": {
      const declaration = parents.get(parent);
      const exported =
        declaration !== undefined &&
        parents.get(declaration)?.type === "ExportNamedDeclaration";
      if (parent.id.type === "Identifier" && !exported) {
        followBinding(scan, parent.id);
        return;
      }
      break;
    }
    case "CallExpression": {
      const rel = joinedRel(scan, parent, node);
      if (rel !== null) {
        scan.findings.push({ node: parent, rel });
        return;
      }
      break;
    }
  }
  scan.findings.push({ node, unchecked: TREE_ROOT_USE });
}

const SCOPES = new Set<Node["type"]>([
  "Program",
  "BlockStatement",
  "StaticBlock",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "SwitchStatement",
]);

/** Every use, within its scope, of a binding declared to hold the tree root. */
function followBinding(
  scan: Scan,
  id: Extract<Node, { type: "Identifier" }>,
): void {
  const { parsed } = scan;
  let scope = parsed.parent.get(id);
  while (scope !== undefined && !SCOPES.has(scope.type)) {
    scope = parsed.parent.get(scope);
  }
  if (scope === undefined) return;
  for (const node of parsed.nodes) {
    if (node.type !== "Identifier" || node.name !== id.name || node === id) {
      continue;
    }
    if (node.start < scope.start || node.end > scope.end) continue;
    const parent = parsed.parent.get(node);
    if (parent?.type === "VariableDeclarator" && parent.id === node) continue;
    if (isReference(scan, node)) treeRootUse(scan, node);
  }
}

/** `FACTORY_TREE_ROOT` taken off the environment at `node`, if it is. */
function treeRootSources(scan: Scan, node: Node): void {
  if (isTreeRootMember(scan, node)) {
    treeRootUse(scan, node);
    return;
  }
  if (node.type !== "VariableDeclarator" || node.id.type !== "ObjectPattern") {
    return;
  }
  if (node.init === null || !isEnv(scan, node.init)) return;
  for (const property of node.id.properties) {
    if (property.type !== "Property") continue;
    const { key } = property;
    const name = key.type === "Identifier" ? key.name : stringValue(key);
    if (name !== TREE_ROOT) continue;
    const value =
      property.value.type === "AssignmentPattern"
        ? property.value.left
        : property.value;
    if (value.type === "Identifier") followBinding(scan, value);
  }
}

/** The tree reads of the TypeScript source of `file`, in source order. */
export function treeReads(file: string, source: string): TreeRead[] {
  if (!/treeFile|tree-file|FACTORY_TREE_ROOT/.test(source)) return [];
  const parsed = parseSource(file, source);
  const scan: Scan = { parsed, names: importBindings(parsed), findings: [] };
  for (const node of parsed.nodes) {
    // `const env = process.env`: declared before any use, so seen first.
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null &&
      isEnv(scan, node.init)
    ) {
      scan.names.env.add(node.id.name);
    }
    treeFileUses(scan, node);
    indirectImports(scan, node);
    treeRootSources(scan, node);
  }
  return scan.findings
    .sort((a, b) => a.node.start - b.node.start)
    .map(({ node, ...read }) => ({
      line: lineOf(parsed, node.start),
      ...read,
    }));
}
