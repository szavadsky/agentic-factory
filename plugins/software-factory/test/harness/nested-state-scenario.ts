/**
 * Sandbox nested-state scenario, run by `sandbox-nested-state.test.ts` in a
 * child process whose HOME and TMPDIR are scratch dirs. The acpx stub spawns a
 * nested agent inside bwrap, as acpx spawns an adapter binary; the agent writes
 * its harness entry's stateDirs, a parent-created temp dir, its cwd and an
 * unbound path.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SandboxCommand } from "../../src/core/os/index.js";
import { stampScratchOwner } from "../../src/core/scratch-owner.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { tmpBase } from "../helpers/tmp.js";
import { createAcpxStub } from "./acpx-stub.js";

/** One route the scenario runs; `~` in stateDirs is this process's HOME. `configStateDirs` is the harness entry's `stateDirs` and defaults to `stateDirs`; a route that withholds it proves an unbound agent. */
export interface RouteSpec {
  label: string;
  agent: string;
  raw: boolean;
  stateDirs: readonly string[];
  configStateDirs?: readonly string[];
}

interface NestedWrite {
  dir: string;
  result: string;
}

interface NestedReport {
  home: string;
  cwd: string;
  state: NestedWrite[];
  /** NESTED_TMP_DIR write, or "skipped" when the route passes none. */
  tmp: string;
  cwdWrite: string;
  /** Write outside every bind: an EROFS here proves the child is sandboxed. */
  outside: string;
}

export interface ScenarioResult {
  turns: Array<{
    label: string;
    stop: { kind: string };
    report: NestedReport;
    tmpWritten: boolean;
  }>;
  auth: { ok: boolean; sessioned: boolean; prompted: boolean };
}

/**
 * The nested agent: reports every write rather than failing, so a missing bind
 * reads as EROFS in the report instead of an opaque nonzero exit.
 */
const NESTED_AGENT = `#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const attempt = (write) => {
  try {
    write();
    return "ok";
  } catch (error) {
    return error?.code ?? "error";
  }
};
const stateDirs = JSON.parse(process.env.NESTED_STATE_DIRS ?? "[]");
const state = stateDirs.map((dir) => ({
  dir,
  result: attempt(() => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "nested-state.txt"), "ok");
  }),
}));
const tmpDir = process.env.NESTED_TMP_DIR;
const tmp = tmpDir
  ? attempt(() => fs.writeFileSync(path.join(tmpDir, "nested-tmp.txt"), "ok"))
  : "skipped";
const cwdWrite = attempt(() =>
  fs.writeFileSync(path.join(process.cwd(), "nested-cwd.txt"), "ok"),
);
const outsideDir = process.env.NESTED_OUTSIDE_DIR;
const outside = outsideDir
  ? attempt(() => {
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, "nested-outside.txt"), "ok");
    })
  : "skipped";
fs.writeFileSync(
  process.env.NESTED_REPORT,
  JSON.stringify({
    home: os.homedir(),
    cwd: process.cwd(),
    state,
    tmp,
    cwdWrite,
    outside,
  }),
);
`;

const BWRAP_ARGS = [
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--unshare-all",
  "--share-net",
  "--die-with-parent",
];

function bwrapBase(): SandboxCommand {
  const binary = Bun.which("bwrap");
  if (!binary) throw new Error("bwrap is not installed");
  return { binary, args: [...BWRAP_ARGS] };
}

/** The command head acpx dispatches to, naming the route's nested binary. */
function agentHead(agent: string): string {
  const head = agent.trim().split(/\s+/)[0] ?? "";
  if (!head) throw new Error(`route has no command head: "${agent}"`);
  return path.basename(head);
}

/** The nested binary a route's head names, created once per scenario. */
function nestedBinary(root: string, agent: string): string {
  const binary = path.join(root, "bin", agentHead(agent));
  if (!fs.existsSync(binary)) {
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, NESTED_AGENT, { mode: 0o755 });
  }
  return binary;
}

function expandHome(dir: string): string {
  return dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(2)) : dir;
}

function nestedEnv(
  spec: RouteSpec,
  paths: { report: string; outside: string; tmpDir?: string },
): Record<string, string> {
  return {
    NESTED_STATE_DIRS: JSON.stringify(spec.stateDirs.map(expandHome)),
    NESTED_REPORT: paths.report,
    NESTED_OUTSIDE_DIR: paths.outside,
    ...(paths.tmpDir ? { NESTED_TMP_DIR: paths.tmpDir } : {}),
  };
}

function readReport(reportPath: string): NestedReport {
  if (!fs.existsSync(reportPath)) {
    throw new Error(`nested agent wrote no report at ${reportPath}`);
  }
  return JSON.parse(fs.readFileSync(reportPath, "utf8")) as NestedReport;
}

async function runTurn(
  root: string,
  sandbox: SandboxCommand,
  spec: RouteSpec,
  tmpDirs: string[],
): Promise<ScenarioResult["turns"][number]> {
  const cwd = path.join(root, "cwd", spec.label);
  const sessionDir = path.join(root, "sessions", spec.label);
  const outcomeDir = path.join(root, "outcome", spec.label);
  for (const dir of [cwd, sessionDir, outcomeDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Created parent-side under TMPDIR and handed to the child by path, like
  // the acpx probe cwd and runProcess temp dirs; `main` removes it.
  const tmpDir = fs.mkdtempSync(
    path.join(tmpBase(), `nested-tmp-${spec.label}-`),
  );
  stampScratchOwner(tmpDir);
  tmpDirs.push(tmpDir);
  const reportPath = path.join(
    os.homedir(),
    ".acpx",
    `nested-report-${spec.label}.json`,
  );
  const stub = createAcpxStub({
    usage: { input: 10, output: 5 },
    nestedAgent: {
      binary: nestedBinary(root, spec.agent),
      env: nestedEnv(spec, {
        report: reportPath,
        outside: path.join(root, "outside", spec.label),
        tmpDir,
      }),
    },
  });
  const harness = new AcpxHarness({
    id: `nested-${spec.label}`,
    binary: stub.binary,
    sessionDir,
    retention: "short",
    sandbox,
    acpx: {
      agent: spec.agent,
      raw: spec.raw,
      stateDirs: [...(spec.configStateDirs ?? spec.stateDirs)],
    },
  });
  try {
    const turned = await harness.turn({
      model: { id: "fake-host/m1" },
      cwd,
      prompt: "write the nested state",
      outcomePath: path.join(outcomeDir, "outcome.yaml"),
      timeouts: { responseMs: 0, noProgressMs: 30_000, abortMs: 120_000 },
    });
    return {
      label: spec.label,
      stop: turned.stop,
      report: readReport(reportPath),
      tmpWritten: fs.existsSync(path.join(tmpDir, "nested-tmp.txt")),
    };
  } finally {
    stub.cleanup();
  }
}

/**
 * The auth probe creates its throwaway session (no live prompt) and closes
 * it; the stub invocation record proves session creation ran and no prompt
 * was sent.
 */
async function runAuth(
  root: string,
  sandbox: SandboxCommand,
  spec: RouteSpec,
): Promise<ScenarioResult["auth"]> {
  fs.mkdirSync(path.join(root, "sessions", "auth"), { recursive: true });
  const stub = createAcpxStub();
  const harness = new AcpxHarness({
    id: "nested-auth",
    binary: stub.binary,
    sessionDir: path.join(root, "sessions", "auth"),
    retention: "short",
    sandbox,
    acpx: {
      agent: spec.agent,
      raw: spec.raw,
      stateDirs: [...(spec.configStateDirs ?? spec.stateDirs)],
    },
  });
  try {
    const probe = await harness.auth({ id: "fake-host/m1" });
    const calls = stub.invocations();
    return {
      ok: probe.ok,
      sessioned: calls.some((args) => args.includes("new")),
      prompted: calls.some((args) => args.includes("-s")),
    };
  } finally {
    stub.cleanup();
  }
}

async function main(): Promise<void> {
  const [root, specsPath, resultPath] = process.argv.slice(2);
  if (!root || !specsPath || !resultPath) {
    throw new Error(
      "usage: nested-state-scenario <root> <specs.json> <result.json>",
    );
  }
  const specs = JSON.parse(fs.readFileSync(specsPath, "utf8")) as RouteSpec[];
  const authSpec = specs[0];
  if (!authSpec) throw new Error("scenario needs at least one route");
  const sandbox = bwrapBase();
  const turns: ScenarioResult["turns"] = [];
  const tmpDirs: string[] = [];
  try {
    for (const spec of specs) {
      turns.push(await runTurn(root, sandbox, spec, tmpDirs));
    }
    const auth = await runAuth(root, sandbox, authSpec);
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, JSON.stringify({ turns, auth }, null, 2));
  } finally {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
