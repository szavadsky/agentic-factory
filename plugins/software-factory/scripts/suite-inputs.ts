/**
 * The dependency tree of one suite: the package files its cached verdict
 * depends on, and the tree inputs above the package it reads.
 *
 * Code is found by walking imports. No import shows what a file reads by path
 * at runtime (a spawned or bundled source, an asset, a scanned tree): the
 * manifest, config/test-suites.json, declares that under `reads`, keyed by the
 * reading file, so a suite carries it exactly when its tree holds the reader.
 * A test reads above the package only through `treeFile("…")`, found here; package code that does declares the `TREE_INPUTS` entry.
 */
import fs from "node:fs";
import path from "node:path";
import { walkFiles } from "../src/core/files.js";
import { hostOs } from "../src/core/os/index.js";
import { parseSource, stringValue } from "./ast.js";
import { TREE_INPUTS } from "./run-tests-cached-core.js";

/** The runner: its code decides every suite's verdict. */
const RUNNER = ["scripts/run-tests.ts", "scripts/run-tests-cached.ts"];

/**
 * Read by every suite: the package setup and the assets the kernel loads.
 * `config/` and the shared test support are listed file by file, because one
 * file of each must stay out.
 */
const SHARED_INPUTS = [
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  "prompts/**",
  "schemas/**",
  "test/fixtures/**",
];

/** Shared helpers and preloads: any test may load one, also by path. */
const TEST_SUPPORT = ["test/helpers", "test/setup"];

/**
 * Keys no suite by itself: a suite's own membership is in its inputs, and
 * another suite's membership or declared read is not its dependency.
 */
const MANIFEST = "config/test-suites.json";

/** Runtime reads no import shows: reading file to package-relative globs, or to `TREE_INPUTS` entries for a read above the package. */
export type DeclaredReads = Readonly<Record<string, readonly string[]>>;

export function declaredReads(pkg: string): DeclaredReads {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(pkg, MANIFEST), "utf8"),
  ) as { reads?: DeclaredReads };
  return manifest.reads ?? {};
}

function matches(pkg: string, glob: string): string[] {
  return [...new Bun.Glob(glob).scanSync({ cwd: pkg, dot: true })].map((file) =>
    hostOs().repoPath(file),
  );
}

/** Declarations that name no file, so they would silently key nothing. */
export function declaredReadsProblems(pkg: string): string[] {
  return Object.entries(declaredReads(pkg)).flatMap(([reader, globs]) => [
    ...(fs.existsSync(path.join(pkg, reader))
      ? []
      : [`reads: ${reader} names no file`]),
    ...globs
      .filter(
        (glob) =>
          !TREE_INPUTS.includes(glob) && matches(pkg, glob).length === 0,
      )
      .map(
        (glob) => `reads: ${reader} declares ${glob}, which matches no file`,
      ),
  ]);
}

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/**
 * The files `source` imports by relative path. A file that does not parse and
 * an import that resolves to nothing add no edge: loading either reds the
 * suite, a red run is never cached, and the repair changes a keyed file or
 * this list.
 */
function importsOf(file: string, source: string): string[] {
  const transpiler = transpilers[file.endsWith("x") ? "tsx" : "ts"];
  let imports: { path: string }[];
  try {
    // scanImports rejects a shebang line.
    imports = transpiler.scanImports(source.replace(/^#!.*/, ""));
  } catch (error) {
    if ((error as Error).name === "BuildMessage") return [];
    throw error;
  }
  return imports.flatMap((imported) => {
    if (!imported.path.startsWith(".")) return [];
    try {
      return [Bun.resolveSync(imported.path, path.dirname(file))];
    } catch (error) {
      if ((error as Error).name === "ResolveMessage") return [];
      throw error;
    }
  });
}

/** Every `treeFile(…)` call of one source; `rel` is null unless a literal. */
export function treeFileCalls(
  file: string,
  source: string,
): { offset: number; rel: string | null }[] {
  if (!source.includes("treeFile")) return [];
  return parseSource(file, source).nodes.flatMap((node) => {
    if (
      node.type !== "CallExpression" ||
      node.callee.type !== "Identifier" ||
      node.callee.name !== "treeFile"
    ) {
      return [];
    }
    const [arg] = node.arguments;
    return [
      { offset: node.start, rel: arg === undefined ? null : stringValue(arg) },
    ];
  });
}

export function isAtOrBelow(rel: string, dir: string): boolean {
  return rel === dir || rel.startsWith(`${dir}/`);
}

/** The `TREE_INPUTS` entries the source's `treeFile` calls read. */
function treeFileInputs(file: string, source: string): string[] {
  return treeFileCalls(file, source).flatMap(({ rel }) => {
    // An unchecked path (lint refuses it) may read any tree input.
    if (rel === null) return TREE_INPUTS;
    const read = path.posix.normalize(rel);
    return TREE_INPUTS.filter((input) => isAtOrBelow(read, input));
  });
}

export interface SuiteDependencies {
  /** Turbo inputs: package-relative files and globs. */
  inputs: string[];
  /** The `TREE_INPUTS` entries the suite reads. */
  treeInputs: string[];
}

export function suiteDependencies(
  pkg: string,
  suiteFiles: readonly string[],
): SuiteDependencies {
  const reads = declaredReads(pkg);
  const listed = (dir: string, keep: (rel: string) => boolean) =>
    walkFiles(path.join(pkg, dir), () => true)
      .map((file) => hostOs().repoPath(path.relative(pkg, file)))
      .filter(keep);
  const support = TEST_SUPPORT.flatMap((dir) =>
    listed(dir, (rel) => !rel.endsWith(".test.ts")),
  );
  const inputs = new Set([
    ...SHARED_INPUTS,
    ...listed("config", (rel) => rel !== MANIFEST),
    ...support,
  ]);
  const treeInputs = new Set<string>();
  const files = new Set([...suiteFiles, ...RUNNER, ...support]);
  // A Set also yields the entries added during the walk, so this is transitive.
  for (const rel of files) {
    const file = path.join(pkg, rel);
    inputs.add(rel);
    for (const glob of reads[rel] ?? []) {
      if (TREE_INPUTS.includes(glob)) {
        treeInputs.add(glob);
        continue;
      }
      inputs.add(glob);
      for (const read of matches(pkg, glob)) files.add(read);
    }
    if (!/\.[cm]?[jt]sx?$/.test(rel)) continue;
    const source = fs.readFileSync(file, "utf8");
    for (const imported of importsOf(file, source)) {
      files.add(hostOs().repoPath(path.relative(pkg, imported)));
    }
    for (const input of treeFileInputs(file, source)) treeInputs.add(input);
  }
  return { inputs: [...inputs].sort(), treeInputs: [...treeInputs].sort() };
}
