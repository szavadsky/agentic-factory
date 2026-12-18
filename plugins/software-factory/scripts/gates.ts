#!/usr/bin/env bun
/**
 * Package gates as the promotion gate sees them: copy the package working tree
 * (including the uncommitted merge under test) to a bare temp dir with no
 * bootstrap/ sibling and no worktree parent, then install and run one gate or
 * all of them. Tests reaching outside the package fail here, not only at
 * promote time.
 *
 * Usage: bun scripts/gates.ts [package-dir] [gate]
 *   gate: typecheck | tests | format | lint | schema | schema-validation (default: all)
 * `scripts/gates.sh` is the shell face of this file: one exec, no logic.
 *
 * The schema-validation gate also validates the repo's schema-enforced files.
 * The export carries only the package, so both roots arrive in the
 * environment: FACTORY_REPO_ROOT carries the artifact checkout (tasks, class,
 * outcomes) and FACTORY_TREE_ROOT the git toplevel of the tree under test
 * (its repo/run config and process override for schema-validation). A caller
 * may point FACTORY_REPO_ROOT at another checkout carrying the artifact tree
 * (e.g. the ops checkout).
 * Otherwise the invoking directory wins when it carries the artifact tree; a
 * bare checkout (task worktree, merge scratch) falls back to the worktree on
 * the repo's base branch, where the operator runs, and finally to the
 * invoking directory.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { isWindowsPath } from "../src/core/checks/paths.js";
import {
  scratchVerdict,
  stampScratchOwner,
  type ScratchLiveness,
} from "../src/core/scratch-owner.js";
import { errorMessage, escapeRegExp } from "../src/core/text.js";
import { ANSI } from "../src/kernel/gates-normalise.js";

/**
 * Temp dirs of this factory older than
 * this many minutes are eviction candidates; age alone proves nothing,
 * reclaim also requires a scratch ownership stamp whose owner is proven gone
 * (src/core/scratch-owner.ts); far above the longest gate wall, so a young dir
 * is never a candidate.
 */
const STALE_TMP_MINUTES = 360;

/** Repo-config gate id to package script; `schema` is the short alias. */
const GATE_SCRIPTS = new Map<string, string>([
  ["typecheck", "typecheck"],
  ["tests", "test:gate"],
  ["format", "format"],
  ["lint", "lint"],
  ["schema", "schema-validation"],
  ["schema-validation", "schema-validation"],
]);

/** `all` runs these; the separate schema-validation id would only repeat one. */
const ALL_GATES = ["typecheck", "tests", "format", "lint", "schema"] as const;

const EXPECTED_GATES =
  "typecheck, tests, format, lint, schema, schema-validation or all";

/** The export never carries dependencies or VCS data. */
const EXCLUDED_ENTRIES = new Set(["node_modules", ".git"]);

/** Candidate basenames only; a match makes a dir a candidate, never proof of factory ownership — the stamp decides. */
const STALE_PREFIX = /^factory-/;

function failUnknownGate(gate: string): never {
  console.error(`gates: unknown gate '${gate}' (expected ${EXPECTED_GATES})`);
  process.exit(2);
}

/** The package script for one gate id; an unknown id stops before the export. */
function scriptFor(gate: string): string {
  const script = GATE_SCRIPTS.get(gate);
  if (script === undefined) failUnknownGate(gate);
  return script;
}

/** Package scripts to run for one gate id; `all` expands to every gate. */
function gateScripts(gate: string): string[] {
  if (gate === "all") return ALL_GATES.map(scriptFor);
  return [scriptFor(gate)];
}

function warnStaleTmp(dir: string): void {
  console.error(`gates: could not evict every stale temp dir under ${dir}`);
}

/**
 * Removes `factory-*` directories directly under `dir` whose
 * mtime is more than `minutes` old, except `keep`. Reclaim requires proven
 * abandonment (a scratch ownership stamp whose owner is proven gone);
 * active or foreign dirs are spared silently and uncertain ones warn and
 * are spared. A failed removal warns and does not fail the gate.
 */
export function evictStaleTmp(
  dir: string,
  minutes: number,
  keep = "",
  liveness?: ScratchLiveness,
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // An unwritable or vanished scratch root is a warning, never a gate verdict.
    warnStaleTmp(dir);
    return;
  }
  const now = Date.now();
  let failed = false;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === keep || !STALE_PREFIX.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    // `find -ignore_readdir_race`: an entry a concurrent run removed is not work.
    const stats = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stats) continue;
    if (now - stats.mtimeMs <= minutes * 60_000) continue;
    const verdict = scratchVerdict(full, liveness);
    if (verdict.verdict === "uncertain") {
      console.error(
        `gates: sparing stale temp dir ${full}: scratch ownership uncertain (${verdict.reason})`,
      );
      continue;
    }
    if (verdict.verdict !== "abandoned") continue;
    try {
      fs.rmSync(full, { recursive: true, force: true });
    } catch {
      failed = true;
    }
  }
  if (failed) warnStaleTmp(dir);
}

/** True for an existing directory; also the shell's `[ -d ]` test. */
function isExistingDir(target: string): boolean {
  return fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** The worktree on `base`, by its exact `branch refs/heads/<base>` line. */
function worktreeForBranch(
  porcelain: string,
  base: string,
): string | undefined {
  const want = `branch refs/heads/${base}`;
  let current: string | undefined;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    else if (line === want) return current;
  }
  return undefined;
}

/**
 * The checkout carrying the artifact tree. The kernel spawns gates from a task
 * worktree or merge scratch, where .factory/artifacts is gitignored, so the
 * base-branch worktree is the schema gate's tree.
 */
function artifactCheckout(): string | undefined {
  let config: string;
  try {
    config = fs.readFileSync(".factory/repo.yaml", "utf8");
  } catch {
    // No repo config here: a package-only export or an outside fixture.
    return undefined;
  }
  const base = /^baseBranch:.*$/m
    .exec(config)?.[0]
    .replace(/^baseBranch:[ \t]*/, "")
    .replace(/["'\s]/g, "");
  if (!base) return undefined;
  const listed = spawnSync("git", ["worktree", "list", "--porcelain"], {
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (listed.status !== 0) return undefined;
  const worktree = worktreeForBranch(listed.stdout, base);
  if (!worktree) return undefined;
  const artifacts = path.join(worktree, ".factory/artifacts");
  return isExistingDir(artifacts) ? worktree : undefined;
}

/** The artifact checkout, defaulted when the caller exported no root. */
function repoRoot(): string {
  const configured = process.env.FACTORY_REPO_ROOT;
  if (configured) return configured;
  const cwd = process.cwd();
  if (isExistingDir(path.join(cwd, ".factory/artifacts"))) return cwd;
  return artifactCheckout() ?? cwd;
}

/** The git toplevel of the tree under test, or the invoking directory. */
function treeRoot(): string {
  const configured = process.env.FACTORY_TREE_ROOT;
  if (configured) return configured;
  const toplevel = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const found = toplevel.status === 0 ? toplevel.stdout.trim() : "";
  return found || process.cwd();
}

/** Copies the package tree without node_modules/.git, as tar's excludes did. */
function exportPackage(pkg: string, destination: string): void {
  for (const entry of fs.readdirSync(pkg, { withFileTypes: true })) {
    if (EXCLUDED_ENTRIES.has(entry.name)) continue;
    fs.cpSync(path.join(pkg, entry.name), path.join(destination, entry.name), {
      recursive: true,
      filter: (source) => !EXCLUDED_ENTRIES.has(path.basename(source)),
    });
  }
  // tar restored the source dir's old mtime onto the export; a concurrent
  // run's eviction would read that as stale.
  const now = new Date();
  fs.utimesSync(destination, now, now);
}

const TRAILING_ANSI = new RegExp(`(?:${ANSI.source})+$`);
/** One slash, or one or two backslashes for JSON-escaped Windows paths. */
const NESTED_SEPARATOR = "(?:\\\\\\\\|\\\\|/)";

/**
 * Rewrites paths under the fresh export directory to package-relative paths,
 * so relocated exports print the same diagnostics. Native, forward-slash,
 * backslash, JSON-escaped and realpath variants are matched at exact path
 * boundaries; ANSI sequences before a path do not hide its boundary.
 */
export function exportPathRewriter(
  exportDir: string,
): (text: string) => string {
  const roots = new Set<string>();
  const add = (dir: string): void => {
    const variants = [
      dir,
      dir.replaceAll("\\", "/"),
      dir.replaceAll("/", "\\"),
    ];
    for (const variant of variants) {
      roots.add(variant);
      if (variant.includes("\\")) roots.add(variant.replaceAll("\\", "\\\\"));
    }
  };
  add(path.resolve(exportDir));
  add(fs.realpathSync(exportDir));
  const rules = [...roots]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((variant) => {
      const flags = isWindowsPath(variant) ? "gi" : "g";
      const escaped = escapeRegExp(variant);
      return {
        nested: new RegExp(`${escaped}${NESTED_SEPARATOR}`, flags),
        exact: new RegExp(`${escaped}(?![\\w./\\\\-])`, flags),
      };
    });
  const boundaryAt = (text: string, index: number): boolean => {
    if (index === 0) return true;
    const before = text.slice(0, index).replace(TRAILING_ANSI, "");
    if (before === "") return true;
    const last = before.slice(-1);
    return last !== "" && !/[\w./\\-]/.test(last);
  };
  const replaceAt = (
    text: string,
    pattern: RegExp,
    replacement: string,
  ): string =>
    text.replace(pattern, (match: string, offset: number, whole: string) =>
      boundaryAt(whole, offset) ? replacement : match,
    );
  return (text: string): string => {
    let out = text;
    for (const rule of rules) out = replaceAt(out, rule.nested, "");
    for (const rule of rules) out = replaceAt(out, rule.exact, ".");
    return out;
  };
}

/** Formats a producer diagnostic after rewriting any fresh export paths in it. */
export function producerDiagnostic(
  rewrite: (text: string) => string,
  message: string,
): string {
  return rewrite(`gates: ${message}`);
}

/**
 * Rewrites export-tmp paths inside the report file a package script wrote
 * (`FACTORY_SARIF_PATH` by default), so the report carries package-relative
 * paths like the streamed gate output. No-op when no report path is
 * configured or the file is absent.
 */
export function rewriteGateReport(
  rewrite: (text: string) => string,
  reportFile: string | undefined = process.env.FACTORY_SARIF_PATH,
): void {
  if (!reportFile) return;
  if (!fs.existsSync(reportFile)) return;
  const report = fs.readFileSync(reportFile, "utf8");
  const rewritten = rewrite(report);
  if (rewritten !== report) fs.writeFileSync(reportFile, rewritten);
}

function writeOutput(sink: NodeJS.WriteStream, text: string): Promise<void> {
  if (text === "" || sink.write(text)) return Promise.resolve();
  return new Promise((resolve) => sink.once("drain", resolve));
}

async function pumpLines(
  source: Readable | null,
  sink: NodeJS.WriteStream,
  rewrite: (line: string) => string,
): Promise<void> {
  if (!source) return;
  source.setEncoding("utf8");
  let pending = "";
  for await (const chunk of source) {
    pending += chunk;
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline + 1);
      pending = pending.slice(newline + 1);
      await writeOutput(sink, rewrite(line));
      newline = pending.indexOf("\n");
    }
  }
  if (pending !== "") await writeOutput(sink, rewrite(pending));
}

/** Runs one command in `cwd`, streaming package-relative output; returns its exit status. */
async function runScript(
  command: string,
  args: readonly string[],
  cwd: string,
  rewrite: (line: string) => string,
): Promise<number> {
  const child = spawn(command, [...args], {
    windowsHide: true,
    cwd: path.resolve(cwd),
    stdio: ["inherit", "pipe", "pipe"],
  });
  let spawnError: Error | undefined;
  child.on("error", (error) => {
    spawnError = error;
  });
  const closed = new Promise<number | null>((resolve) => {
    child.on("close", (code) => resolve(code));
  });
  const [code] = await Promise.all([
    closed,
    pumpLines(child.stdout, process.stdout, rewrite),
    pumpLines(child.stderr, process.stderr, rewrite),
  ]);
  if (spawnError) {
    console.error(
      producerDiagnostic(rewrite, `${command}: ${spawnError.message}`),
    );
    return 127;
  }
  return code ?? 1;
}

async function main(): Promise<number> {
  const [packageArg, gateArg] = process.argv.slice(2);
  const pkg = path.resolve(packageArg || path.resolve(import.meta.dir, ".."));
  const scripts = gateScripts(gateArg || "all");
  process.env.FACTORY_REPO_ROOT = repoRoot();
  process.env.FACTORY_TREE_ROOT = treeRoot();

  const tmpRoot = (process.env.TMPDIR || os.tmpdir()).replace(/\/+$/, "");
  const tmp = fs.mkdtempSync(`${tmpRoot}/factory-gates.`);
  stampScratchOwner(tmp);
  const rewrite = exportPathRewriter(tmp);
  try {
    evictStaleTmp(tmpRoot, STALE_TMP_MINUTES, path.basename(tmp));
    try {
      exportPackage(pkg, tmp);
    } catch (error) {
      console.error(
        producerDiagnostic(
          rewrite,
          `could not export ${pkg}: ${errorMessage(error)}`,
        ),
      );
      return 1;
    }
    if (!fs.existsSync(path.join(tmp, "package.json"))) {
      console.error(producerDiagnostic(rewrite, "no package.json in export"));
      return 1;
    }
    const installed = await runScript(
      "bun",
      ["install", "--frozen-lockfile", "--silent"],
      tmp,
      rewrite,
    );
    if (installed !== 0) return installed;
    for (const script of scripts) {
      const code = await runScript("bun", ["run", script], tmp, rewrite);
      rewriteGateReport(rewrite);
      if (code !== 0) return code;
    }
    return 0;
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch (error) {
      console.error(
        producerDiagnostic(
          rewrite,
          `could not remove ${tmp}: ${errorMessage(error)}`,
        ),
      );
    }
  }
}

if (import.meta.main) process.exit(await main());
