/**
 * The cache key of one test suite: the files whose content can change its
 * result. The static import closure of the suite's test files (parsed with
 * oxc-parser) plus the inputs every suite shares. A test reaching code outside
 * its imports makes that closure stale, so the closure also follows the
 * repository entry files a test-side file names (`bin/factory.ts`,
 * `scripts/lint.ts`, ...), and a suite that exports or spawns the whole
 * package takes every source tree.
 */
import fs from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";
import { escapeRegExp } from "../src/core/text.js";
import type { TestSuite } from "./test-suites.js";

/** Files and trees every suite's result depends on. */
const SHARED_INPUTS = [
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  "README.md",
  "test/setup/**",
  "test/helpers/**",
  "test/fixtures/**",
  // Read at runtime by src (templates, schemas, config), never imported.
  "prompts/**",
  "schemas/**",
  "config/**",
  "skills/**",
  "vendor/**",
  "docs/**",
];

/** The cached runner itself; every suite runs through it. */
const RUNNER_ENTRY = "scripts/run-tests.ts";

/** Source trees a suite takes whole when it reaches the entire package. */
const SOURCE_TREES = ["src/**", "bin/**", "scripts/**"];

/** Entry files whose use runs the whole package, beyond any import. */
const WHOLE_PACKAGE_ENTRIES = new Set(["gates.sh", "gates.ts"]);

/** Turbo state that must never feed a hash: it is rewritten by every run. */
const NEVER_INPUTS = ["!.turbo/**", "!.suite-junit/**"];

export interface SuiteInputs {
  /** Turbo `inputs` globs, package-relative. */
  inputs: string[];
  /** The suite takes every source tree because it reaches the whole package. */
  wide: boolean;
}

const SOURCE_EXTENSIONS = [".ts", ".json"];

/** The package file a relative specifier from `from` names, if any. */
function resolveRelative(
  pkg: string,
  from: string,
  specifier: string,
): string | undefined {
  const base = path.resolve(pkg, path.dirname(from), specifier);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    ...SOURCE_EXTENSIONS.map((ext) => base + ext),
    ...SOURCE_EXTENSIONS.map((ext) => path.join(base, `index${ext}`)),
  ];
  for (const candidate of candidates) {
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      return path.relative(pkg, candidate).split(path.sep).join("/");
    }
  }
  return undefined;
}

/** Relative module specifiers a TypeScript source imports or re-exports. */
function relativeSpecifiers(file: string, source: string): string[] {
  const { module } = parseSync(file, source);
  const specifiers: string[] = [];
  for (const entry of module.staticImports) {
    specifiers.push(entry.moduleRequest.value);
  }
  for (const entry of module.staticExports) {
    for (const exported of entry.entries) {
      if (exported.moduleRequest) specifiers.push(exported.moduleRequest.value);
    }
  }
  for (const entry of module.dynamicImports) {
    const text = source.slice(
      entry.moduleRequest.start,
      entry.moduleRequest.end,
    );
    const literal = /^(["'`])([^"'`$]*)\1$/.exec(text.trim());
    if (literal?.[2] !== undefined) specifiers.push(literal[2]);
  }
  return specifiers.filter((specifier) => specifier.startsWith("."));
}

/** An entry file under `bin/` or `scripts/` and how test code names it. */
interface Entry {
  name: string;
  path: string;
  /** Matches the entry as a path or as a quoted segment of a joined path. */
  named: RegExp;
}

function entryFiles(pkg: string): Entry[] {
  const entries: Entry[] = [];
  for (const dir of ["bin", "scripts"]) {
    const root = path.join(pkg, dir);
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root)) {
      const asPath = `(?<![\\w-])${dir}/${escapeRegExp(name)}(?![\\w-])`;
      const asSegment = `["'\`]${escapeRegExp(name)}["'\`]`;
      entries.push({
        name,
        path: `${dir}/${name}`,
        named: new RegExp(`${asPath}|${asSegment}`),
      });
    }
  }
  return entries;
}

/** Calls that start another process. */
const SPAWNS = /\b(?:spawn|spawnSync|exec|execFile|execFileSync|execSync)\(/;

/**
 * `source` with template-literal bodies emptied: fixture text that quotes a
 * spawn is data, not a process this test starts.
 */
function withoutTemplateText(source: string): string {
  return source.replace(/`(?:\\[\s\S]|[^`\\])*`/g, "``");
}

/** True when a spawning `source` hands a name bound to the entry to a call. */
function spawnsEntry(source: string, entry: Entry): boolean {
  if (!SPAWNS.test(source)) return false;
  for (const line of source.split("\n")) {
    const bound = /\b(\w+)\s*=[^=]/.exec(line)?.[1];
    if (
      bound !== undefined &&
      entry.named.test(line) &&
      new RegExp(`[\\[(]\\s*${bound}\\b`).test(source)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * What a test-side source reaches beyond its imports: the entry files it names
 * and whether it runs the whole package.
 */
function entriesReached(
  source: string,
  entries: readonly Entry[],
): { paths: string[]; wide: boolean } {
  const paths: string[] = [];
  let wide = false;
  for (const entry of entries) {
    if (!entry.named.test(source)) continue;
    if (WHOLE_PACKAGE_ENTRIES.has(entry.name)) {
      wide ||= spawnsEntry(withoutTemplateText(source), entry);
    } else {
      paths.push(entry.path);
    }
  }
  return { paths, wide };
}

/**
 * Every package file statically reachable from `roots`, sorted, and whether a
 * test-side file in it runs the whole package.
 */
function closureOf(
  pkg: string,
  roots: readonly string[],
): { files: string[]; wide: boolean } {
  const entries = entryFiles(pkg);
  const seen = new Set<string>();
  const queue = [...roots];
  let wide = false;
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    if (!file.endsWith(".ts")) continue;
    const source = fs.readFileSync(path.join(pkg, file), "utf8");
    for (const specifier of relativeSpecifiers(file, source)) {
      const resolved = resolveRelative(pkg, file, specifier);
      if (resolved !== undefined) queue.push(resolved);
    }
    if (!file.startsWith("test/")) continue;
    const reached = entriesReached(source, entries);
    queue.push(...reached.paths);
    wide ||= reached.wide;
  }
  return { files: [...seen].sort(), wide };
}

/** Turbo `inputs` for `suite` in the package at `pkg`. */
export function suiteInputs(pkg: string, suite: TestSuite): SuiteInputs {
  const { files, wide } = closureOf(pkg, [...suite.files, RUNNER_ENTRY]);
  return {
    inputs: [
      ...new Set([
        ...SHARED_INPUTS,
        ...files,
        ...(wide ? SOURCE_TREES : []),
        ...NEVER_INPUTS,
      ]),
    ],
    wide,
  };
}
