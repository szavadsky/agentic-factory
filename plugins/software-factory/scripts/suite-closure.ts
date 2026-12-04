/**
 * Per-suite import closure for the cached test runner. Starting from the
 * suite's test files (plus the test command itself, which shapes every run),
 * it follows every relative import with bun's resolver and returns the
 * reached files, package-relative. The wrapper feeds that list to turbo's
 * `inputs` instead of the blanket `src/**` / `scripts/**` globs, so a source
 * change re-runs only the suites that import it. Specifiers come from
 * oxc-parser's module records, never from a hand-rolled scan; bare and
 * builtin specifiers are covered by `package.json` / `bun.lock`, and
 * runtime-read trees (prompts, schemas, config, fixtures) stay blanket
 * inputs in the wrapper. Parsing hundreds of files is too slow for a cache
 * hit, so the wrapper loads the closure through `cachedSuiteClosure`, which
 * memoizes it on disk under `.cache/suite/` and revalidates by content hash.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";
import type { Node } from "oxc-parser";
import { childNodes } from "./ast.js";

/** Parsed for further imports; anything else (json, yaml, …) is a leaf. */
const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/** The string a dynamic-import span names, when it is a plain literal. */
function dynamicSpecifier(
  source: string,
  start: number,
  end: number,
): string | undefined {
  const raw = source.slice(start, end);
  if (raw.length < 2) return undefined;
  const quote = raw[0] as string;
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  if (raw[raw.length - 1] !== quote) return undefined;
  const inner = raw.slice(1, -1);
  if (quote === "`" && inner.includes("${")) return undefined;
  return inner;
}

/** The on-disk closure record `cachedSuiteClosure` reads and writes. */
interface ClosureCache {
  version: 1;
  /** sha256 of this walker's own source; a walker edit invalidates the memo. */
  walker: string;
  roots: string[];
  files: string[];
  hash: string;
}

function isClosureCache(value: unknown): value is ClosureCache {
  if (typeof value !== "object" || value === null) return false;
  const cache = value as Record<string, unknown>;
  return (
    cache.version === 1 &&
    typeof cache.walker === "string" &&
    Array.isArray(cache.roots) &&
    cache.roots.every((root) => typeof root === "string") &&
    Array.isArray(cache.files) &&
    cache.files.every((file) => typeof file === "string") &&
    typeof cache.hash === "string"
  );
}

function sameStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length && left.every((item, i) => item === right[i])
  );
}

/**
 * One hash over the relative paths and contents of `files`, or undefined
 * when any file is missing. A changed import edge always changes an edge
 * file's content; an unresolvable import means a red run, which turbo never
 * caches, so a matching hash means the closure is unchanged.
 */
function closureHash(
  root: string,
  files: readonly string[],
): string | undefined {
  const hash = createHash("sha256");
  for (const rel of files) {
    let content: string;
    try {
      content = fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      return undefined;
    }
    hash.update(`\0${rel}\0`).update(content);
  }
  return hash.digest("hex");
}

/** sha256 of this file's own content, or undefined when it cannot be read. */
function walkerHash(): string | undefined {
  try {
    return createHash("sha256")
      .update(fs.readFileSync(import.meta.path, "utf8"))
      .digest("hex");
  } catch {
    return undefined;
  }
}

/** Relative `require("…")` targets; oxc's module records cover the rest. */
function requireSpecifiers(program: Node): string[] {
  const out: string[] = [];
  const stack: Node[] = [program];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "require"
    ) {
      const first = node.arguments[0];
      if (
        first !== undefined &&
        first.type === "Literal" &&
        typeof first.value === "string"
      ) {
        out.push(first.value);
      }
    }
    for (const child of childNodes(node)) stack.push(child);
  }
  return out;
}

/** Every module specifier one file names, static or dynamic. */
function importSpecifiers(file: string, source: string): string[] {
  const parsed = parseSync(file, source);
  const out: string[] = [];
  for (const imp of parsed.module.staticImports) {
    out.push(imp.moduleRequest.value);
  }
  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.moduleRequest !== null) out.push(entry.moduleRequest.value);
    }
  }
  for (const dyn of parsed.module.dynamicImports) {
    const spec = dynamicSpecifier(
      source,
      dyn.moduleRequest.start,
      dyn.moduleRequest.end,
    );
    if (spec !== undefined) out.push(spec);
  }
  if (source.includes("require(")) {
    for (const spec of requireSpecifiers(parsed.program)) out.push(spec);
  }
  return out;
}

/** The breadth-first walk over a suite's reachable files. */
interface ClosureState {
  prefix: string;
  seen: Set<string>;
  out: string[];
  queue: string[];
}

function enqueue(state: ClosureState, absolute: string): void {
  if (state.seen.has(absolute)) return;
  state.seen.add(absolute);
  if (!absolute.startsWith(state.prefix)) return;
  state.out.push(absolute.slice(state.prefix.length).split(path.sep).join("/"));
  state.queue.push(absolute);
}

function readSource(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function safeSpecifiers(file: string, source: string): string[] {
  try {
    return importSpecifiers(file, source);
  } catch {
    return [];
  }
}

/** A relative specifier resolved inside the package, when it resolves. */
function resolveRelative(spec: string, fromDir: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  try {
    return Bun.resolveSync(spec, fromDir);
  } catch {
    return undefined;
  }
}

function visitFile(state: ClosureState, file: string): void {
  if (!CODE_EXTENSIONS.has(path.extname(file))) return;
  const source = readSource(file);
  if (source === undefined || source === "") return;
  for (const spec of safeSpecifiers(file, source)) {
    const resolved = resolveRelative(spec, path.dirname(file));
    if (resolved !== undefined) enqueue(state, resolved);
  }
}

/**
 * Package-relative posix paths the `roots` (package-relative) import,
 * transitively, roots included, sorted. Unparseable or unreadable files are
 * leaves; specifiers that do not resolve inside the package are skipped.
 */
export function suiteClosure(
  packageDir: string,
  roots: readonly string[],
): string[] {
  const root = fs.realpathSync(packageDir);
  const state: ClosureState = {
    prefix: root + path.sep,
    seen: new Set(),
    out: [],
    queue: [],
  };
  for (const rel of roots) enqueue(state, path.resolve(root, rel));
  let file = state.queue.pop();
  while (file !== undefined) {
    visitFile(state, file);
    file = state.queue.pop();
  }
  return state.out.sort();
}

/**
 * `suiteClosure` memoized at `cachePath` (a worktree-local `.cache/suite/`
 * file): a stored closure whose roots, walker hash and content hash still match is
 * returned without parsing; anything else recomputes and stores. Concurrent
 * runners may recompute or overwrite each other; every stored record is a
 * complete closure, so the loser still reads or writes a valid one.
 */
export function cachedSuiteClosure(
  packageDir: string,
  cachePath: string,
  roots: readonly string[],
): string[] {
  const root = fs.realpathSync(packageDir);
  const walker = walkerHash();
  try {
    const cached: unknown = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (
      isClosureCache(cached) &&
      sameStrings(cached.roots, roots) &&
      cached.walker === walker &&
      cached.files.every(
        (file) =>
          file !== "" && !file.startsWith("..") && !path.isAbsolute(file),
      ) &&
      closureHash(root, cached.files) === cached.hash
    ) {
      return cached.files;
    }
  } catch {
    // Missing, torn or stale: recompute below.
  }
  const files = suiteClosure(packageDir, roots);
  const record: ClosureCache = {
    version: 1,
    walker: walker ?? "",
    roots: [...roots],
    files,
    hash: closureHash(root, files) ?? "",
  };
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record));
    fs.renameSync(tmp, cachePath);
  } catch {
    // A closure the cache cannot hold is still a closure; the next run recomputes.
  }
  return files;
}
