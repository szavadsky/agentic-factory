import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type RunProcessOptions, runProcess } from "../../src/core/proc.js";
import type { SandboxCommand } from "../../src/core/os/index.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { makeTmp } from "../helpers/tmp.js";
import { createAcpxStub } from "./acpx-stub.js";
import { BWRAP, bwrapBase, recordingWrapper } from "./sandbox-helpers.js";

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

/** Writes `inside` under the bound dir and `outside` under an unbound one. */
function writeAcrossBinds(allowed: string, outside: string): string {
  return [
    `printf inside > ${JSON.stringify(path.join(allowed, "inside.txt"))}`,
    `printf outside > ${JSON.stringify(path.join(outside, "outside.txt"))}`,
  ].join("; ");
}

describe("RunProcessOptions.sandbox", () => {
  it.skipIf(!BWRAP)(
    "refuses writes outside its binds when sandbox is passed",
    async () => {
      const allowed = makeTmp("sandbox-allowed-");
      const outside = makeTmp("sandbox-outside-");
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
    const allowed = makeTmp("sandbox-allowed-");
    const outside = makeTmp("sandbox-outside-");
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
    "wraps acpx setup, prompt, usage and probes with per-turn and agent state binds",
    async () => {
      const root = makeTmp("sandbox-acpx-");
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
          const agent = "fake-agent";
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
              recordsRoot,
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
              records: { root: recordsRoot, grant: true },
              timeouts: {
                responseMs: 0,
                noProgressMs: 10_000,
                abortMs: 30_000,
              },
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
            expect(logText).toContain(
              `--ro-bind ${recordsRoot} ${recordsRoot}`,
            );
            expect(logText).not.toContain(`--bind ${recordsRoot} `);
            expect(logText).not.toContain(`--tmpfs ${recordsRoot}`);

            await harness.probe({ id: "fake-host/m1" });
            await harness.auth({ id: "fake-host/m1" });
            const lines = fs.readFileSync(log, "utf8").trim().split("\n");
            // Every acpx child the stub saw went through the wrapper.
            expect(lines.length).toBe(stub.invocations().length);
            const home = os.homedir();
            const acpxBind = `--bind ${path.join(home, ".acpx")} ${path.join(home, ".acpx")}`;
            expect(lines.every((line) => line.includes(acpxBind))).toBe(true);
            expect(
              stub.records().some((record) => record.prompt === "/session"),
            ).toBe(true);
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
});
