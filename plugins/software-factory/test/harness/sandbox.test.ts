import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type RunProcessOptions, runProcess } from "../../src/core/proc.js";
import { type SandboxCommand, turnSandbox } from "../../src/core/sandbox.js";
import { createRealModelCatalog } from "../../src/cli/harnesses.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { OmpRpc } from "../../src/harness/omp/rpc.js";
import { createAcpxStub } from "./acpx-stub.js";
import stateDirsTable from "../../config/acpx-state-dirs.json";

const BWRAP = Bun.which("bwrap");

/** Base bwrap profile read-only at `/` with no writable binds yet. */
function bwrapBase(extraArgs: readonly string[] = []): SandboxCommand {
  if (!BWRAP) throw new Error("bwrap is not installed");
  return {
    binary: BWRAP,
    args: [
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
      ...extraArgs,
    ],
  };
}

/** A bwrap profile with explicit writable binds. */
function bwrapProfile(writable: readonly string[]): SandboxCommand {
  const base = bwrapBase();
  return {
    binary: base.binary,
    args: [...base.args, ...writable.flatMap((dir) => ["--bind", dir, dir])],
  };
}

/** Runs `fn` with `TMPDIR` pointed at an isolated scratch dir. */
async function withScopedTmp<T>(
  root: string,
  fn: (tmpDir: string) => Promise<T>,
): Promise<T> {
  const prev = {
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
  };
  const tmpDir = path.join(root, "tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.TMPDIR = tmpDir;
  process.env.TMP = tmpDir;
  process.env.TEMP = tmpDir;
  try {
    return await fn(tmpDir);
  } finally {
    for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

/** A wrapper that records each invocation's argv and hands over to bwrap. */
function recordingWrapper(dir: string, log: string): string {
  if (!BWRAP) throw new Error("bwrap is not installed");
  const file = path.join(dir, "factory-sandbox");
  fs.writeFileSync(
    file,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(BWRAP)} "$@"\n`,
    { mode: 0o755 },
  );
  return file;
}

/** Writes `inside` under the bound dir and `outside` under an unbound one. */
function writeAcrossBinds(allowed: string, outside: string): string {
  return [
    `printf inside > ${JSON.stringify(path.join(allowed, "inside.txt"))}`,
    `printf outside > ${JSON.stringify(path.join(outside, "outside.txt"))}`,
  ].join("; ");
}

/** Extracts `--bind <src> <dest>` pairs from wrapper args. */
function boundDirs(args: readonly string[]): string[] {
  const bound: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--bind" && args[i + 1] !== undefined) {
      bound.push(args[i + 1]!);
      i += 2;
    }
  }
  return bound;
}

/** A ready-speaking omp stub that checks its env and attempts rw/ro writes. */
function fakeOmp(
  dir: string,
  opts: {
    envFile: string;
    probePathsFile?: string;
    writeTargets?: string[];
    seenFile?: string;
  },
): string {
  const binary = path.join(dir, "fake-omp.js");
  fs.writeFileSync(
    binary,
    `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
${opts.seenFile ? `fs.appendFileSync(${JSON.stringify(opts.seenFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");` : ""}
if (process.argv.includes("models") && process.argv.includes("--json")) {
  fs.writeFileSync(${JSON.stringify(opts.probePathsFile ?? path.join(dir, "models-env.json"))}, JSON.stringify(process.env));
  process.stdout.write(JSON.stringify({ models: [{ provider: "fake", id: "m1", selector: "fake/m1", thinking: ["low"] }] }) + "\\n");
  process.exit(0);
}
if (process.argv.includes("--version")) {
  process.stdout.write("19.1.0\\n");
  process.exit(0);
}
if (process.argv.includes("token")) {
  fs.writeFileSync(${JSON.stringify(opts.probePathsFile ?? path.join(dir, "token-env.json"))}, JSON.stringify(process.env));
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(opts.envFile)}, JSON.stringify(process.env));
const targets = ${JSON.stringify(opts.writeTargets ?? [])};
const results = {};
for (const target of targets) {
  try {
    fs.writeFileSync(path.join(target, "probe.txt"), "ok");
    results[target] = "ok";
  } catch (err) {
    results[target] = err?.code ?? "err";
  }
}
if (targets.length > 0) {
  fs.writeFileSync(path.join(path.dirname(${JSON.stringify(opts.envFile)}), "write-results.json"), JSON.stringify(results));
}
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
process.stdin.setEncoding("utf8");
let buf = "";
let prompted = false;
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\\n")) {
    const idx = buf.indexOf("\\n");
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.type === "prompt") {
      prompted = true;
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 10, output: 5 }, content: [{ type: "text", text: "ok" }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "prompt_result", id: req.id, status: "completed" }) + "\\n");
    } else if (req.type === "get_session_stats") {
      const tokens = prompted ? { input: 10, output: 5 } : { input: 0, output: 0 };
      process.stdout.write(JSON.stringify({ type: "response", id: req.id, success: true, data: { tokens } }) + "\\n");
    } else if (req.type === "get_last_assistant_text") {
      process.stdout.write(JSON.stringify({ type: "response", id: req.id, success: true, data: { text: "ok" } }) + "\\n");
    } else if (req.type === "get_state") {
      process.stdout.write(JSON.stringify({ type: "response", id: req.id, success: true, data: { sessionId: "s1" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ type: "response", id: req.id, success: true, data: {} }) + "\\n");
    }
  }
});
`,
    { mode: 0o755 },
  );
  return binary;
}

describe("turnSandbox profile builder", () => {
  it("derives deduplicated identity binds and never binds recordsRoot", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "turn-sandbox-"));
    try {
      await withScopedTmp(root, async (tmpDir) => {
        const recordsRoot = path.join(root, "records");
        const outcomeDir = path.join(recordsRoot, "demo", "00001-i1-task");
        const cwd = path.join(root, "wt");
        const sessionDir = path.join(root, "sessions");
        const addDir = path.join(root, "goal");
        const built = turnSandbox(
          { binary: "/usr/bin/bwrap", args: ["--ro-bind", "/", "/"] },
          {
            cwd,
            outcomeDir,
            sessionDir,
            extraRw: [addDir, cwd, "", "  ", "~/.omp"],
          },
        );
        expect(built.binary).toBe("/usr/bin/bwrap");
        expect(built.args.slice(0, 3)).toEqual(["--ro-bind", "/", "/"]);
        const bound = boundDirs(built.args);
        expect(bound).toEqual([
          cwd,
          outcomeDir,
          sessionDir,
          tmpDir,
          addDir,
          path.join(os.homedir(), ".omp"),
        ]);
        expect(bound).not.toContain(recordsRoot);
        expect(bound).not.toContain(path.dirname(outcomeDir));
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("RunProcessOptions.sandbox", () => {
  it.skipIf(!BWRAP)(
    "refuses writes outside its binds when sandbox is passed",
    async () => {
      const allowed = fs.mkdtempSync(
        path.join(os.tmpdir(), "sandbox-allowed-"),
      );
      const outside = fs.mkdtempSync(
        path.join(os.tmpdir(), "sandbox-outside-"),
      );
      try {
        const opts: RunProcessOptions = {
          cmd: writeAcrossBinds(allowed, outside),
          cwd: allowed,
          sandbox: bwrapProfile([allowed]),
        };
        const result = await runProcess(opts);
        expect(fs.readFileSync(path.join(allowed, "inside.txt"), "utf8")).toBe(
          "inside",
        );
        expect(result.code).not.toBe(0);
        expect(fs.existsSync(path.join(outside, "outside.txt"))).toBe(false);
      } finally {
        fs.rmSync(allowed, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it("leaves the same child unwrapped when sandbox is omitted", async () => {
    const allowed = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-allowed-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-outside-"));
    try {
      const result = await runProcess({
        cmd: writeAcrossBinds(allowed, outside),
        cwd: allowed,
      });
      expect(result.code).toBe(0);
      expect(fs.existsSync(path.join(outside, "outside.txt"))).toBe(true);
    } finally {
      fs.rmSync(allowed, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("per-turn harness and probe wrapping", () => {
  it.skipIf(!BWRAP)(
    "wraps omp turns with per-turn binds and blocks writes outside them",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-omp-"));
      try {
        await withScopedTmp(root, async (tmpDir) => {
          const cwd = path.join(root, "cwd");
          const sessionDir = path.join(root, "sessions");
          const recordsRoot = path.join(root, "records");
          const outcomeDir = path.join(recordsRoot, "demo", "00001-turn");
          const addDir = path.join(root, "add-dir");
          const outside = path.join(root, "outside");
          const log = path.join(root, "wrapper.log");
          for (const d of [cwd, sessionDir, outcomeDir, addDir, outside]) {
            fs.mkdirSync(d, { recursive: true });
          }

          const base = bwrapBase([
            "--setenv",
            "FACTORY_SANDBOX_MARKER",
            "wrapped",
          ]);
          const sandbox: SandboxCommand = {
            binary: recordingWrapper(root, log),
            args: base.args,
          };
          const envFile = path.join(cwd, "omp-env.json");
          const probeFile = path.join(tmpDir, "probe-env.json");
          const seenFile = path.join(tmpDir, "seen-argv.jsonl");
          const binary = fakeOmp(root, {
            envFile,
            probePathsFile: probeFile,
            seenFile,
            writeTargets: [
              cwd,
              outcomeDir,
              sessionDir,
              addDir,
              tmpDir,
              recordsRoot,
              outside,
            ],
          });

          const omp = new OmpHarness({
            binary,
            sessionDir,
            retention: "short",
            sandbox,
          });
          const res = await omp.turn({
            model: { id: "fake/m1" },
            cwd,
            prompt: "hello",
            outcomePath: path.join(outcomeDir, "outcome.yaml"),
            addDirs: [addDir],
            onLive: () => {},
            timeouts: { idleMs: 10_000, wallMs: 30_000 },
          });

          expect(res.stop.kind).toBe("done");
          expect(
            JSON.parse(fs.readFileSync(envFile, "utf8")).FACTORY_SANDBOX_MARKER,
          ).toBe("wrapped");
          expect(
            JSON.parse(
              fs.readFileSync(path.join(cwd, "write-results.json"), "utf8"),
            ),
          ).toEqual({
            [cwd]: "ok",
            [outcomeDir]: "ok",
            [sessionDir]: "ok",
            [addDir]: "ok",
            [tmpDir]: "ok",
            [recordsRoot]: "EROFS",
            [outside]: "EROFS",
          });
          expect(fs.existsSync(path.join(recordsRoot, "probe.txt"))).toBe(
            false,
          );
          expect(fs.existsSync(path.join(outside, "probe.txt"))).toBe(false);

          await omp.probe({ id: "fake/m1" });
          await omp.auth({ id: "fake/m1" });
          const catalog = createRealModelCatalog({ omp: binary }, [], sandbox);
          expect(await catalog("omp", "fake/m1")).toBe(true);
          const invocations = fs
            .readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean);
          const seen = fs
            .readFileSync(seenFile, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as string[]);
          // Every omp spawn the stub saw went through the wrapper.
          expect(seen.length).toBe(invocations.length);
          expect(seen.length).toBeGreaterThanOrEqual(5);
          const home = os.homedir();
          const ompBind = `--bind ${path.join(home, ".omp")} ${path.join(home, ".omp")}`;
          expect(invocations.every((line) => line.includes(ompBind))).toBe(
            true,
          );
        });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!BWRAP)(
    "wraps acpx setup, prompt, usage and probes with per-turn and agent state binds",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-acpx-"));
      try {
        await withScopedTmp(root, async () => {
          const cwd = path.join(root, "cwd");
          const sessionDir = path.join(root, "sessions");
          const recordsRoot = path.join(root, "records");
          const outcomeDir = path.join(recordsRoot, "demo", "00002-turn");
          const agentState = path.join(root, "agent-state");
          const log = path.join(root, "wrapper.log");
          for (const d of [cwd, sessionDir, outcomeDir]) {
            fs.mkdirSync(d, { recursive: true });
          }
          const [agent, tableDirs] = Object.entries(stateDirsTable)[0]!;
          const stub = createAcpxStub({
            envFile: path.join(cwd, "acpx-env.json"),
            sessionUsage: { input: 10, output: 5 },
          });
          try {
            const base = bwrapBase([
              "--setenv",
              "FACTORY_SANDBOX_MARKER",
              "wrapped",
            ]);
            const sandbox: SandboxCommand = {
              binary: recordingWrapper(root, log),
              args: base.args,
            };
            const harness = new AcpxHarness({
              id: "fake-agent",
              binary: stub.binary,
              sessionDir,
              retention: "short",
              sandbox,
              acpx: {
                agent,
                usage: { command: "/session" },
                stateDirs: [agentState],
              },
            });

            const turned = await harness.turn({
              model: { id: "fake-host/m1" },
              cwd,
              prompt: "Say [[text:PONG]]",
              outcomePath: path.join(outcomeDir, "outcome.yaml"),
              addDirs: [path.dirname(stub.binary)],
              timeouts: { idleMs: 10_000, wallMs: 30_000 },
            });
            expect(turned.stop).toEqual({ kind: "done" });
            expect(
              JSON.parse(
                fs.readFileSync(path.join(cwd, "acpx-env.json"), "utf8"),
              ).FACTORY_SANDBOX_MARKER,
            ).toBe("wrapped");
            // stateDirs was created and bound into the wrapper args.
            expect(fs.existsSync(agentState)).toBe(true);
            const logText = fs.readFileSync(log, "utf8");
            expect(logText).toContain(`--bind ${outcomeDir} ${outcomeDir}`);
            expect(logText).toContain(`--bind ${agentState} ${agentState}`);
            expect(logText).not.toContain(`--bind ${recordsRoot} `);

            await harness.probe({ id: "fake-host/m1" });
            await harness.auth({ id: "fake-host/m1" });
            const lines = fs.readFileSync(log, "utf8").trim().split("\n");
            // Every acpx child the stub saw went through the wrapper.
            expect(lines.length).toBe(stub.invocations().length);
            const home = os.homedir();
            const acpxBind = `--bind ${path.join(home, ".acpx")} ${path.join(home, ".acpx")}`;
            const agentStateDir = path.join(home, tableDirs[0]!.slice(2));
            const agentBind = `--bind ${agentStateDir} ${agentStateDir}`;
            expect(lines.every((line) => line.includes(acpxBind))).toBe(true);
            expect(lines.some((line) => line.includes(agentBind))).toBe(true);
            expect(lines.some((line) => line.includes("/session"))).toBe(true);
            expect(lines.some((line) => line.includes("preflight"))).toBe(true);
          } finally {
            stub.cleanup();
          }
        });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!BWRAP)(
    "accepts direct sandbox option on OmpRpc.launch",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-rpc-"));
      try {
        const envFile = path.join(root, "rpc-env.json");
        const sandbox = bwrapProfile([root]);
        sandbox.args = [
          ...sandbox.args,
          "--setenv",
          "FACTORY_SANDBOX_MARKER",
          "wrapped",
        ];
        const rpc = await OmpRpc.launch(
          {
            binary: fakeOmp(root, { envFile }),
            args: [],
            cwd: root,
            sandbox,
          },
          5_000,
        );
        await rpc.close();
        expect(
          JSON.parse(fs.readFileSync(envFile, "utf8")).FACTORY_SANDBOX_MARKER,
        ).toBe("wrapped");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
