#!/usr/bin/env bun
/**
 * Package gates as the promotion gate sees them: copy the package working tree
 * (including the uncommitted merge under test) to a bare temp dir with no
 * bootstrap/ sibling and no worktree parent, then install and run one gate or
 * all of them.
 * Tests reaching outside the package fail here, not only at
 * promote time.
 *
 * Usage: bun scripts/gates.ts [package-dir] [gate]
 *   gate: typecheck | tests | format | lint | schema | schema-validation | fast (default: all)
 * `scripts/gates.sh` is the shell face of this file: one exec, no logic.
 *
 * The schema-validation gate also validates the repo's schema-enforced files.
 * The export carries only the package, so both roots arrive in the
 * environment: FACTORY_REPO_ROOT carries the artifact checkout (tasks, class,
 * outcomes) and FACTORY_TREE_ROOT the git toplevel of the tree under test
 * (its repo/run config and process override for schema-validation). Both
 * roots are resolved via the shared `src/kernel/gate-roots.ts`, and direct
 * schema-validation shares it. A caller may point FACTORY_REPO_ROOT at
 * another checkout carrying the artifact tree (e.g. the ops checkout).
 * Otherwise the invoking directory wins when it carries the artifact tree; a
 * bare checkout (task worktree, merge scratch) falls back to the worktree on
 * the repo's base branch, where the operator runs, and finally to the
 * invoking directory.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { isWindowsPath } from "../src/core/checks/paths.js";
import type { Lease } from "../src/core/lease-store-types.js";
import { hostOs } from "../src/core/os/index.js";
import { stampScratchOwner } from "../src/core/scratch-owner.js";
import {
  TEST_DURATIONS_PATH_ENV,
  testDurationsPath,
} from "../src/core/test-durations.js";
import { errorMessage, escapeRegExp } from "../src/core/text.js";
import { gateArtifactRoot, gateTreeRoot } from "../src/kernel/gate-roots.js";
import { ANSI } from "../src/kernel/gates-normalise.js";
import { STALE_TMP_MINUTES, sweepStaleTmpRoots } from "./stale-tmp.js";
import { acquireTestsGateLease } from "./tests-gate-lease.js";

/** Repo-config gate id to commands (`bun` args); `schema` is the short alias. */
const GATE_COMMANDS = new Map<string, readonly (readonly string[])[]>([
  ["typecheck", [["run", "typecheck"]]],
  ["tests", [["run", "test:gate"]]],
  ["format", [["run", "format"]]],
  ["lint", [["run", "lint"]]],
  ["schema", [["run", "schema-validation"]]],
  ["schema-validation", [["run", "schema-validation"]]],
  [
    "fast",
    [
      ["run", "typecheck"],
      ["scripts/run-tests.ts", "--suite", "fast"],
      ["run", "format"],
      ["run", "lint"],
      ["run", "schema-validation"],
    ],
  ],
]);

/** `all` runs these; the separate schema-validation id would only repeat one. */
const ALL_GATES = ["typecheck", "tests", "format", "lint", "schema"] as const;

const EXPECTED_GATES =
  "typecheck, tests, format, lint, schema, schema-validation, fast or all";

/** The export never carries dependencies or VCS data. */
const EXCLUDED_ENTRIES = new Set(["node_modules", ".git"]);

function failUnknownGate(gate: string): never {
  console.error(`gates: unknown gate '${gate}' (expected ${EXPECTED_GATES})`);
  process.exit(2);
}

/** The commands for one gate id; an unknown id stops before the export. */
function commandsFor(gate: string): readonly (readonly string[])[] {
  const commands = GATE_COMMANDS.get(gate);
  if (commands === undefined) failUnknownGate(gate);
  return commands;
}

/** Commands to run for one gate id; `all` expands to every gate. */
function gateCommands(gate: string): (readonly string[])[] {
  if (gate === "all") return ALL_GATES.flatMap(commandsFor);
  return [...commandsFor(gate)];
}

/** Only gates that run the test suite contend for the tests-gate lease. */
function leaseGateFor(gate: string): "tests" | undefined {
  return gate === "tests" || gate === "fast" || gate === "all"
    ? "tests"
    : undefined;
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
  lease?: Lease,
): Promise<number> {
  const child = spawn(command, [...args], {
    windowsHide: true,
    cwd: path.resolve(cwd),
    env: lease ? { ...process.env, ...lease.env() } : process.env,
    stdio: ["inherit", "pipe", "pipe"],
  });
  if (child.pid !== undefined) lease?.bindChild(child.pid);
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
  const [packageArg, rawGateArg] = process.argv.slice(2);
  const gateArg = rawGateArg || "all";
  const pkg = path.resolve(packageArg || path.resolve(import.meta.dir, ".."));
  if (!process.env[TEST_DURATIONS_PATH_ENV]?.trim()) {
    process.env[TEST_DURATIONS_PATH_ENV] = testDurationsPath(pkg);
  }
  const commands = gateCommands(gateArg);
  const cwd = process.cwd();
  process.env.FACTORY_REPO_ROOT = gateArtifactRoot(cwd);
  process.env.FACTORY_TREE_ROOT = gateTreeRoot(cwd);

  const leaseGateId = leaseGateFor(gateArg);
  const lease = leaseGateId
    ? await acquireTestsGateLease({ label: "gates", gateId: leaseGateId })
    : undefined;
  const tmpRoot = (process.env.TMPDIR || os.tmpdir()).replace(/\/+$/, "");
  const tmp = fs.mkdtempSync(`${tmpRoot}/factory-gates.`);
  stampScratchOwner(tmp);
  const rewrite = exportPathRewriter(tmp);
  try {
    sweepStaleTmpRoots(
      tmpRoot,
      [os.tmpdir(), hostOs().nativeTempRoot()],
      STALE_TMP_MINUTES,
      path.basename(tmp),
    );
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
      lease,
    );
    if (installed !== 0) return installed;
    for (const command of commands) {
      const code = await runScript("bun", command, tmp, rewrite, lease);
      rewriteGateReport(rewrite);
      if (code !== 0) return code;
    }
    return 0;
  } finally {
    await lease?.release();
    try {
      fs.rmSync(tmp, {
        recursive: true,
        force: true,
        maxRetries: 8,
        retryDelay: 50,
      });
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
