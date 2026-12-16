import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Node, Program } from "oxc-parser";
import {
  childNodes,
  lineOf,
  parseSource,
  type ParsedSource,
} from "../scripts/ast.js";
import { hostOs } from "../src/core/os/index.js";
import { makeTmp, removeTree } from "./helpers/tmp.js";

const PACKAGE_ROOT = path.join(import.meta.dir, "..");
const TEST_ROOT = import.meta.dir;
const TEST_TIMEOUT_MS = 120_000;
if (process.platform === "win32") setDefaultTimeout(TEST_TIMEOUT_MS);

interface Resolution {
  file: string;
  line: number;
  target: string;
}

interface Context {
  root: string;
  file: string;
  consts: Map<string, Node>;
}

function testSources(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".ts")) found.push(full);
    }
  };
  walk(dir);
  return found.sort();
}

/** Top-level constants, so `const ROOT = path.resolve(...)` stays evaluable. */
function topLevelConstants(program: Program): Map<string, Node> {
  const map = new Map<string, Node>();
  for (const statement of program.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const decl of statement.declarations) {
      if (decl.id.type === "Identifier" && decl.init !== null) {
        map.set(decl.id.name, decl.init);
      }
    }
  }
  return map;
}

/** `import.meta.dir` and `import.meta.url` by their property name. */
function metaName(node: Node): string | undefined {
  if (node.type !== "MemberExpression" || node.computed) return undefined;
  const meta = node.object;
  if (
    meta.type !== "MetaProperty" ||
    meta.meta.name !== "import" ||
    meta.property.name !== "meta"
  ) {
    return undefined;
  }
  return node.property.type === "Identifier" ? node.property.name : undefined;
}

interface Evaluated {
  value: string;
  anchored: boolean;
}

function evaluateName(
  id: Node,
  ctx: Context,
  seen: Set<string>,
): Evaluated | undefined {
  if (id.type !== "Identifier") return undefined;
  if (id.name === "__dirname") {
    return { value: path.dirname(ctx.file), anchored: true };
  }
  if (id.name === "__filename") return { value: ctx.file, anchored: true };
  const init = ctx.consts.get(id.name);
  if (init === undefined || seen.has(id.name)) return undefined;
  seen.add(id.name);
  try {
    return evaluate(init, ctx, seen);
  } finally {
    seen.delete(id.name);
  }
}

/** `new URL(relative, base)` with both sides folded to a path. */
function evaluateUrl(
  node: Node,
  ctx: Context,
  seen: Set<string>,
): Evaluated | undefined {
  if (node.type !== "NewExpression" || node.callee.type !== "Identifier") {
    return undefined;
  }
  if (node.callee.name !== "URL") return undefined;
  const args = node.arguments ?? [];
  const [relative, base] = args;
  if (relative === undefined || base === undefined) return undefined;
  const href = evaluate(relative, ctx, seen);
  const root = evaluate(base, ctx, seen);
  if (href === undefined || root === undefined) return undefined;
  if (!URL.canParse(href.value, root.value)) return undefined;
  return {
    value: new URL(href.value, root.value).href,
    anchored: root.anchored,
  };
}

function evaluateParts(
  args: readonly Node[],
  ctx: Context,
  seen: Set<string>,
): Evaluated[] | undefined {
  const parts: Evaluated[] = [];
  for (const arg of args) {
    const part = evaluate(arg, ctx, seen);
    if (part === undefined) return undefined;
    parts.push(part);
  }
  return parts;
}

function evaluatePath(
  method: string,
  parts: Evaluated[],
  cwd: string,
): Evaluated | undefined {
  const values = parts.map((part) => part.value);
  const anchored = parts.some((part) => part.anchored);
  if (method === "resolve") {
    // `resolve` reads a bare relative path against the process cwd, which is
    // the package root for a suite run.
    const fromCwd = values[0] !== undefined && !path.isAbsolute(values[0]);
    return {
      value: path.resolve(...(fromCwd ? [cwd, ...values] : values)),
      anchored: anchored || fromCwd,
    };
  }
  if (method === "join") return { value: path.join(...values), anchored };
  const [single] = values;
  if (method === "dirname" && values.length === 1 && single !== undefined) {
    return { value: path.dirname(single), anchored };
  }
  return undefined;
}

function evaluateFileUrl(
  call: Node,
  ctx: Context,
  seen: Set<string>,
): Evaluated | undefined {
  if (call.type !== "CallExpression") return undefined;
  const [arg] = call.arguments;
  if (arg === undefined) return undefined;
  const href = evaluate(arg, ctx, seen);
  if (href === undefined || !href.value.startsWith("file:")) return undefined;
  return { value: fileURLToPath(href.value), anchored: href.anchored };
}

/** One constant path expression, folded; `undefined` when it is not one. */
function evaluate(
  node: Node,
  ctx: Context,
  seen: Set<string>,
): Evaluated | undefined {
  const expr = unwrap(node);
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return { value: expr.value, anchored: false };
  }
  if (expr.type === "TemplateLiteral" && expr.expressions.length === 0) {
    const quasi = expr.quasis[0];
    if (quasi === undefined) return undefined;
    const value = quasi.value.cooked ?? quasi.value.raw;
    return { value, anchored: false };
  }
  if (expr.type === "Identifier") return evaluateName(expr, ctx, seen);
  const meta = metaName(expr);
  if (meta === "dir") {
    return { value: path.dirname(ctx.file), anchored: true };
  }
  if (meta === "url") {
    return { value: pathToFileURL(ctx.file).href, anchored: true };
  }
  if (expr.type === "NewExpression") return evaluateUrl(expr, ctx, seen);
  if (expr.type === "CallExpression") return evaluateCall(expr, ctx, seen);
  return undefined;
}

/** Strips the TS and grouping wrappers a path expression wears. */
function unwrap(node: Node): Node {
  let current = node;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "ChainExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function evaluateCall(
  call: Node,
  ctx: Context,
  seen: Set<string>,
): Evaluated | undefined {
  if (call.type !== "CallExpression") return undefined;
  const callee = unwrap(call.callee);
  if (callee.type !== "MemberExpression") {
    if (callee.type === "Identifier" && callee.name === "fileURLToPath") {
      return evaluateFileUrl(call, ctx, seen);
    }
    return undefined;
  }
  if (callee.computed || callee.property.type !== "Identifier")
    return undefined;
  const method = callee.property.name;
  const owner = callee.object;
  if (owner.type !== "Identifier") return undefined;
  if (owner.name === "process" && method === "cwd") {
    return { value: ctx.root, anchored: true };
  }
  if (owner.name !== "path") return undefined;
  const parts = evaluateParts(call.arguments, ctx, seen);
  return parts === undefined
    ? undefined
    : evaluatePath(method, parts, ctx.root);
}

function escapes(
  parsed: ParsedSource,
  ctx: Context,
  node: Node,
): Resolution | undefined {
  if (node.type !== "CallExpression") return undefined;
  const target = evaluate(node, ctx, new Set());
  if (target === undefined || !target.anchored) return undefined;
  if (!path.isAbsolute(target.value)) return undefined;
  const within = path.relative(ctx.root, target.value);
  if (within !== ".." && !within.startsWith(`..${path.sep}`)) return undefined;
  return {
    file: hostOs().repoPath(path.relative(ctx.root, ctx.file)),
    line: lineOf(parsed, node.start),
    target: target.value,
  };
}

/**
 * Every test-source resolution that lands outside the package, by file and
 * line.
 */
function findEscapes(root: string, testRoot: string): Resolution[] {
  const found: Resolution[] = [];
  for (const file of testSources(testRoot)) {
    const parsed = parseSource(file, fs.readFileSync(file, "utf8"));
    const ctx: Context = {
      root,
      file,
      consts: topLevelConstants(parsed.program),
    };
    const visit = (node: Node): void => {
      const hit = escapes(parsed, ctx, node);
      if (hit) found.push(hit);
      for (const child of childNodes(node)) visit(child);
    };
    visit(parsed.program);
  }
  return found;
}

function fixture(files: Record<string, string>): string {
  const root = makeTmp("package-boundary-");
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

function scanFixture(files: Record<string, string>): Resolution[] {
  const root = fixture(files);
  try {
    return findEscapes(root, path.join(root, "test"));
  } finally {
    removeTree(root);
  }
}

describe("package boundary", () => {
  it(
    "keeps every test source resolving inside the package",
    () => {
      // The package-only export carries nothing beside the package, so a test
      // that resolves a sibling is red at promote, not here.
      expect(findEscapes(PACKAGE_ROOT, TEST_ROOT)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it("flags a path expression that leaves the package root", () => {
    const found = scanFixture({
      "test/violating.test.ts":
        'const outside = path.resolve(import.meta.dir, "../../outside.txt");\n',
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ file: "test/violating.test.ts", line: 1 });
  });

  it("flags path segments that leave the package root when joined", () => {
    const found = scanFixture({
      "test/violating.test.ts":
        'const outside = path.join(import.meta.dir, "..", "..", "..");\n',
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ file: "test/violating.test.ts", line: 1 });
  });

  it("flags a relative resolve that leaves the package from the suite cwd", () => {
    const found = scanFixture({
      "test/violating.test.ts":
        'const outside = path.resolve("../../outside.txt");\n',
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ file: "test/violating.test.ts", line: 1 });
  });

  it("ignores absolute system paths that do not derive from the file", () => {
    expect(
      scanFixture({
        "test/system.test.ts": 'const bin = path.dirname("/bin/true");\n',
      }),
    ).toEqual([]);
  });

  it("permits in-package resolutions", () => {
    expect(
      scanFixture({
        "test/inside/data.test.ts":
          'const data = path.resolve(import.meta.dir, "../fixtures/data.txt");\n',
      }),
    ).toEqual([]);
  });
});
